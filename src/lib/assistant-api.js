import { Router } from "express";
import { redactForAssistant } from "./assistant-redaction.js";
import { resolveStack, toSecurity } from "./assistant-stack.js";
import { MAX_FAILURE_LOOKUPS, assistantFailure, failureNotComputed, isFailedBuild } from "./assistant-failure.js";
import { buildAdminContext } from "./assistant-admin-context.js";

/**
 * Veyra için salt okunur uçlar: GET /api/assistant/v1/...
 *
 * Kurallar:
 *  - Kimlik doğrulama yalnız asistan jetonuyla (bkz. assistant-tokens.js).
 *  - Her proje isteği, kimliğin jetonun açık listesinde OLMASINI ve hesabın
 *    hâlâ sahibi olmasını ister; aksi hâlde 404 (varlık bilgisi sızmaz).
 *  - Yanıtlar mevcut işleyicilerin çıktısı değildir: her uç açık bir alan
 *    listesiyle yeni nesne kurar, böylece sonradan eklenen alanlar sızmaz.
 *
 * Veri erişimi `data` ile enjekte edilir (assistant-data.js); bu dosya
 * veritabanı/Redis/Coolify'a doğrudan bağlanmaz.
 */

export const MAX_BUILDS = 20;
export const DEFAULT_BUILDS = 10;
export const MAX_LOG_LINES = 200;
export const MAX_LOG_BYTES = 64 * 1024;
export const DEFAULT_USAGE_RANGE = "24h";

const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BUILD_ID_SHAPE = /^(?:event:[0-9a-f-]{36}|[a-z0-9_-]{6,100})$/i;
const RANGE_SHAPE = /^[0-9]{1,3}[a-z]{1,2}$/;
const ENV_KEY_MAX = 256;
const NOT_FOUND_CODES = new Set(["DEPLOYMENT_NOT_FOUND", "BUILD_NOT_FOUND"]);

class RequestError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

const notFound = () => new RequestError(404, "NOT_FOUND");

/** Günlükler jeton oluşturulurken açıkça verilmiş bir yetkidir (varsayılan kapalı). */
function requireLogsPermission(req) {
  if (!req.assistant.allowLogs) throw new RequestError(403, "ASSISTANT_LOGS_NOT_PERMITTED");
}

const isoOrNull = (value) => {
  const time = value ? new Date(value).getTime() : NaN;
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
};
const numberOrNull = (value) => {
  const number = value === null || value === undefined || value === "" ? NaN : Number(value);
  return Number.isFinite(number) ? number : null;
};
const textOrNull = (value) => (typeof value === "string" && value ? value : null);

/** "owner/name" — kimlik bilgisi taşıyan bir URL gelse bile yalnız yol kullanılır. */
export function repositoryName(repoUrl) {
  try {
    const path = new URL(String(repoUrl)).pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "");
    return path ? path.slice(0, 200) : null;
  } catch {
    return null;
  }
}

function planName(name, fallback) {
  if (typeof name === "string") return name;
  return textOrNull(name?.en) ?? textOrNull(name?.tr) ?? fallback ?? null;
}

export function toProject(row) {
  const domains = [row.custom_domain, row.domain].filter((domain) => typeof domain === "string" && domain);
  return {
    id: row.id,
    name: row.name,
    status: row.status,
    type: row.coolify_resource_kind ?? "APPLICATION",
    framework: textOrNull(row.build_pack),
    url: domains.length ? `https://${domains[0]}` : null,
    domains,
    repo: {
      provider: textOrNull(row.source_provider),
      name: repositoryName(row.repo_url),
      branch: textOrNull(row.branch),
    },
    plan: {
      id: textOrNull(row.plan_id),
      name: planName(row.plan_name, row.plan_id),
      cpuLimit: numberOrNull(row.cpu_limit),
      memoryMb: numberOrNull(row.memory_mb),
      diskGb: numberOrNull(row.disk_gb),
      appQuota: numberOrNull(row.app_quota),
    },
    lastDeployedAt: isoOrNull(row.last_deployed_at),
    updatedAt: isoOrNull(row.updated_at),
  };
}

export const toBuild = (build, failure = null) => ({
  id: String(build.id),
  status: textOrNull(build.status),
  commit: textOrNull(build.commit),
  commitMessage: textOrNull(build.commitMessage) ? redactForAssistant(build.commitMessage).slice(0, 500) : null,
  startedAt: isoOrNull(build.startedAt),
  finishedAt: isoOrNull(build.finishedAt),
  trigger: textOrNull(build.trigger),
  // Yalnız neden kodu; günlük metni asla. Başarısız değilse null.
  failure: isFailedBuild(build) ? (failure ?? failureNotComputed()) : null,
});

/**
 * Başarısız derlemelerin en yeni MAX_FAILURE_LOOKUPS tanesi için günlük
 * sunucuda okunup koda indirilir; eskilerde ve okunamayanlarda "not_computed".
 */
async function failuresFor(data, userId, projectId, builds) {
  const failed = builds.filter(isFailedBuild).slice(0, MAX_FAILURE_LOOKUPS);
  const settled = await Promise.allSettled(failed.map((build) => data.getBuild(userId, projectId, String(build.id))));
  const byId = new Map();
  failed.forEach((build, index) => {
    const result = settled[index];
    if (result.status === "fulfilled") byId.set(build.id, assistantFailure(result.value?.log));
  });
  return byId;
}

/**
 * Son `maxLines` satır ve en çok `maxBytes` bayt. Maskeleme kesmeden ÖNCE
 * yapılır; kesim bir sırrı yarıda bırakıp maskelemeyi atlatamaz.
 */
export function boundedLog(raw, { maxLines = MAX_LOG_LINES, maxBytes = MAX_LOG_BYTES } = {}) {
  const text = typeof raw === "string" ? redactForAssistant(raw) : "";
  const all = text.split("\n");
  let lines = all.slice(-maxLines);
  let truncated = all.length > lines.length;
  let body = lines.join("\n");
  if (Buffer.byteLength(body) > maxBytes) {
    body = Buffer.from(body).subarray(-maxBytes).toString("utf8").replace(/^�+/, "");
    truncated = true;
    lines = body.split("\n");
  }
  return { text: body, lineCount: body ? lines.length : 0, truncated };
}

export function toEnvKeys(envs) {
  if (!Array.isArray(envs)) return [];
  return envs
    .filter((env) => env && !env.is_preview && typeof env.key === "string" && env.key && env.key.length <= ENV_KEY_MAX)
    .map((env) => {
      const updatedAt = isoOrNull(env.updated_at);
      return {
        key: env.key,
        // Değer yalnız boş mu diye bakılıp hemen atılır; hiçbir yanıt alanına girmez.
        isEmpty: env.value_hidden !== true && (typeof env.value !== "string" || env.value.length === 0),
        ...(updatedAt ? { updatedAt } : {}),
      };
    });
}

const usagePoint = (point) => ({
  at: isoOrNull(point?.at),
  cpuPercent: numberOrNull(point?.cpuPercent),
  memoryMb: numberOrNull(point?.memoryMb),
});

export function toUsage(report, projectId) {
  const resource = (report?.resources ?? []).find((candidate) => candidate.id === projectId);
  return {
    range: textOrNull(report?.range),
    intervalMinutes: numberOrNull(report?.intervalMinutes),
    latestAt: isoOrNull(report?.latestAt),
    stale: report?.stale === true,
    cpuCount: numberOrNull(report?.cpuCount),
    resource: resource ? {
      status: textOrNull(resource.status),
      current: usagePoint(resource.current),
      averageCpuPercent: numberOrNull(resource.averageCpuPercent),
      averageMemoryMb: numberOrNull(resource.averageMemoryMb),
      peakCpuPercent: numberOrNull(resource.peakCpuPercent),
      peakMemoryMb: numberOrNull(resource.peakMemoryMb),
      timeline: (resource.timeline ?? []).slice(-500).map(usagePoint),
    } : null,
  };
}

const COMMIT_STATES = new Set(["current", "behind", "ahead", "different", "unknown"]);
const COMMIT_SHAPE = /^[a-f0-9]{7,40}$/i;
const SOURCE_ERROR_SHAPE = /^[A-Z0-9_]{1,64}$/;

/**
 * Canlı sürüm ile dalın son commit'i (deploymentCommitStatus çıktısından açık alan listesi).
 * Commit mesajı ve yazar bilgisi taşınmaz; yalnız SHA, dal adı ve durum kodu.
 */
export function toCommitStatus(status) {
  const sha = (value) => (typeof value === "string" && COMMIT_SHAPE.test(value) ? value.toLowerCase() : null);
  const state = COMMIT_STATES.has(status?.state) ? status.state : "unknown";
  const sourceError = typeof status?.sourceError === "string" && SOURCE_ERROR_SHAPE.test(status.sourceError) ? status.sourceError : null;
  return {
    state,
    liveCommit: sha(status?.deployed),
    latestCommit: sha(status?.latest),
    branch: textOrNull(status?.branch)?.slice(0, 200) ?? null,
    sourceError,
    checkedAt: isoOrNull(status?.checkedAt),
  };
}

function boundedInteger(value, { min, max, fallback }) {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !/^[0-9]{1,6}$/.test(value)) throw new RequestError(400, "INVALID_QUERY");
  const number = Number(value);
  if (number < min) throw new RequestError(400, "INVALID_QUERY");
  return Math.min(number, max);
}

function failure(res, error, logger) {
  if (error instanceof RequestError) return res.status(error.status).json({ status: "Request failed", code: error.code });
  if (NOT_FOUND_CODES.has(error?.code)) return res.status(404).json({ status: "Request failed", code: "NOT_FOUND" });
  if (error?.code === "RESOURCE_RANGE_INVALID") return res.status(400).json({ status: "Request failed", code: "INVALID_QUERY" });
  // Sağlayıcı yanıt gövdeleri sır içerebilir; yalnız hata türü günlüğe yazılır.
  logger.error(`[assistant] işlem başarısız: ${error?.name ?? "Error"} ${error?.code ?? ""}`.trim());
  return res.status(502).json({ status: "Upstream unavailable", code: "ASSISTANT_UPSTREAM_UNAVAILABLE" });
}

export function makeAssistantApi({
  data, platform = null, adminContext = null, requireAssistantToken, preAuthLimiter, tokenLimiter, logger = console,
}) {
  const router = Router();

  // Yalnız okuma: GET/HEAD dışındaki her yöntem kimlik doğrulamadan önce reddedilir.
  router.use((req, res, next) => {
    res.set("Cache-Control", "no-store");
    // Sunucudan sunucuya kullanım: genel CORS katmanının eklediği tarayıcı izni burada kaldırılır.
    res.removeHeader("Access-Control-Allow-Origin");
    res.removeHeader("Access-Control-Allow-Credentials");
    if (req.method === "GET" || req.method === "HEAD") return next();
    res.set("Allow", "GET, HEAD");
    return res.status(405).json({ status: "Method not allowed", code: "ASSISTANT_READ_ONLY" });
  });
  router.use(preAuthLimiter, requireAssistantToken, tokenLimiter);

  /** Kimliği jetonun listesiyle ve gerçek sahiplikle eşleştirir; olmazsa 404. */
  async function scopedProject(req) {
    const id = String(req.params.id ?? "");
    if (!UUID_SHAPE.test(id)) throw notFound();
    const normalized = id.toLowerCase();
    if (req.assistant.scope === "platform") {
      // Platform (yönetici) jetonu: açık liste yok; her dağıtım okunur, yine de yalnız GET ve alan listesiyle.
      const found = platform ? await platform.getProject(req.assistant.userId, normalized) : null;
      if (!found) throw notFound();
      return found;
    }
    if (!req.assistant.deploymentIds.has(normalized)) throw notFound();
    const project = await data.getProject(req.assistant.userId, normalized);
    if (!project) throw notFound();
    return project;
  }

  /** Veri kaynağı bağlamı: kullanıcı jetonunda jetonun hesabı, platform jetonunda projenin sahibi (yalnız okuma). */
  const ownerFor = (req, project) => (req.assistant.scope === "platform" ? project.user_id : req.assistant.userId);

  const route = (handler) => async (req, res) => {
    try {
      await handler(req, res);
    } catch (error) {
      failure(res, error, logger);
    }
  };

  router.get("/projects", route(async (req, res) => {
    if (req.assistant.scope === "platform") {
      const all = platform ? await platform.listProjects(req.assistant.userId) : [];
      return res.json({ projects: all.map(toProject) });
    }
    const ids = [...req.assistant.deploymentIds];
    const rows = ids.length ? await data.listProjects(req.assistant.userId, ids) : [];
    res.json({ projects: rows.map(toProject) });
  }));

  router.get("/projects/:id", route(async (req, res) => {
    const project = await scopedProject(req);
    const stack = await resolveStack(data, ownerFor(req, project), project, { logger });
    res.json({ project: { ...toProject(project), stack } });
  }));

  // Türetilmiş tarama özeti; panel ucu ayrıcalıklı kilit ister, bu uç jetonun sahibi/kapsamıyla sınırlıdır (docs/assistant-tokens.md).
  router.get("/projects/:id/security", route(async (req, res) => {
    const project = await scopedProject(req);
    res.json(toSecurity(await data.latestScan(ownerFor(req, project), project.id)));
  }));

  // Canlı sürüm dalın gerisinde mi? Kaynak sağlayıcı (GitHub/GitLab/Gitea) hesabın KENDİ bağlantısıyla okunur;
  // platform (yönetici) jetonu müşteri adına sağlayıcıya gitmesin diye bu uç yalnız kullanıcı jetonuna açıktır.
  router.get("/projects/:id/commit-status", route(async (req, res) => {
    if (req.assistant.scope === "platform") throw notFound();
    const project = await scopedProject(req);
    res.json({ commitStatus: toCommitStatus(await data.commitStatus(req.assistant.userId, project.id)) });
  }));

  router.get("/projects/:id/builds", route(async (req, res) => {
    const take = boundedInteger(req.query.take, { min: 1, max: MAX_BUILDS, fallback: DEFAULT_BUILDS });
    const project = await scopedProject(req);
    const builds = await data.listBuilds(ownerFor(req, project), project.id, take);
    const list = (Array.isArray(builds) ? builds : []).slice(0, take);
    const failures = await failuresFor(data, ownerFor(req, project), project.id, list);
    res.json({ builds: list.map((build) => toBuild(build, failures.get(build.id))) });
  }));

  router.get("/projects/:id/builds/:buildId/log", route(async (req, res) => {
    requireLogsPermission(req);
    const project = await scopedProject(req);
    if (!BUILD_ID_SHAPE.test(String(req.params.buildId))) throw notFound();
    const build = await data.getBuild(ownerFor(req, project), project.id, req.params.buildId);
    const log = boundedLog(build?.log);
    const failure = isFailedBuild(build) ? assistantFailure(build?.log) : null;
    res.json({ buildLog: { buildId: String(req.params.buildId), failure, lines: log.lineCount, truncated: log.truncated, log: log.text } });
  }));

  router.get("/projects/:id/logs", route(async (req, res) => {
    requireLogsPermission(req);
    const lines = boundedInteger(req.query.lines, { min: 1, max: MAX_LOG_LINES, fallback: MAX_LOG_LINES });
    const project = await scopedProject(req);
    const log = boundedLog(await data.runtimeLogs(ownerFor(req, project), project.id, lines), { maxLines: lines });
    res.json({ logs: { lines: log.lineCount, truncated: log.truncated, log: log.text } });
  }));

  router.get("/projects/:id/env-keys", route(async (req, res) => {
    const project = await scopedProject(req);
    res.json({ envKeys: toEnvKeys(await data.listEnv(project)) });
  }));

  router.get("/projects/:id/usage", route(async (req, res) => {
    const range = req.query.range === undefined ? DEFAULT_USAGE_RANGE : req.query.range;
    if (typeof range !== "string" || !RANGE_SHAPE.test(range)) throw new RequestError(400, "INVALID_QUERY");
    const project = await scopedProject(req);
    res.json({ usage: toUsage(await data.usage(ownerFor(req, project), range), project.id) });
  }));

  // Yönetici özeti (assistant-admin-context.js): yalnız platform jetonu; kullanıcı jetonu için uç yokmuş gibi 404.
  router.get("/admin/context", route(async (req, res) => {
    if (req.assistant.scope !== "platform" || !adminContext) throw notFound();
    res.json({ context: await buildAdminContext(adminContext, Date.now(), logger, req.assistant.userId) });
  }));

  // Tanımsız her şey de 404; asistan alanı hiçbir başka yola düşmez.
  router.use((req, res) => res.status(404).json({ status: "Not found", code: "NOT_FOUND" }));

  return router;
}
