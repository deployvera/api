// Derleme öncesi ön kontrol kapısı: triggerDeploy, Coolify'a /deploy göndermeden hemen önce çağırır.
// Saf değerlendirme build-preflight.js'tedir; burada yalnız okuma, güvenli otomatik düzeltme,
// sonucu saklama ve (yalnız elle başlatılan derlemede) engelleme var.
//
// Ortam:
//   BUILD_PREFLIGHT_MODE    enforce (varsayılan) | warn | off
//   BUILD_PREFLIGHT_AUTOFIX true (varsayılan) | false
// Bu modül LLM kullanmaz; tüm kurallar deterministiktir.
//
// Güvenlik: depo okuması repository-inspection.js ile aynı yetkilendirme ve sınırlarla yapılır;
// Dockerfile/env içeriği yalnız bellekte işlenir. Saklanan ve dönen özet yalnız kod, mesaj,
// dosya/değişken ADI ve port sayısı içerir. Ön kontrol okunamazsa derleme engellenmez (fail-open).


const STORE_TTL_SECONDS = 14 * 24 * 60 * 60;
const COLLECT_TIMEOUT_MS = 8_000;
export const preflightStoreKey = (deploymentId) => `build-preflight:${deploymentId}`;

export function preflightMode(env = process.env) {
  const mode = String(env.BUILD_PREFLIGHT_MODE || "enforce").toLowerCase();
  return ["enforce", "warn", "off"].includes(mode) ? mode : "enforce";
}
export const preflightAutofixEnabled = (env = process.env) => String(env.BUILD_PREFLIGHT_AUTOFIX || "true").toLowerCase() !== "false";

export class BuildPreflightBlockedError extends Error {
  constructor(summary) {
    super("Build preflight found a problem that would make this build fail");
    this.name = "BuildPreflightBlockedError";
    this.code = "BUILD_PREFLIGHT_BLOCKED";
    this.status = 422;
    this.findings = summary.findings.filter((item) => item.severity === "block");
    this.summary = summary;
  }
}

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error("preflight timeout"), { code: "PREFLIGHT_TIMEOUT" })), ms); timer.unref?.(); }),
  ]);
}

function envFacts(envs) {
  const list = Array.isArray(envs) ? envs.filter((env) => env && !env.is_preview && typeof env.key === "string") : [];
  const keys = [...new Set(list.map((env) => env.key))];
  const raw = list.find((env) => env.key === "PORT")?.value;
  const port = /^\d{1,5}$/.test(String(raw ?? "").trim()) ? Number(String(raw).trim()) : null;
}

const CONNECTION_KEY = /^(?:DATABASE|DB|POSTGRES(?:QL)?|PG|MYSQL|MARIADB|MONGO(?:DB)?|REDIS|VALKEY|AMQP|RABBITMQ|CACHE|BROKER)_?(?:URL|URI|HOST|ADDRESS)$/i;
const LOOPBACK = /^(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[?::1\]?)$/i;

/** Yalnız bağlantı değişkenlerinin ana bilgisayarına bakılır (bellekte); dönen değer yalnız ADLARDIR. */
export function loopbackConnectionKeys(envs) {
  const keys = [];
  for (const env of envs) {
    if (!CONNECTION_KEY.test(env.key) || typeof env.value !== "string") continue;
    const value = env.value.trim();
    let host = null;
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) { try { host = new URL(value).hostname; } catch { host = null; } }
    else if (/HOST$/i.test(env.key)) host = value.split(":")[0];
    if (host && LOOPBACK.test(host)) keys.push(env.key);
  }
  return [...new Set(keys)];
}

  const coolify = await import("./coolify.js");
  const { collectPreflightInputs } = await import("./repository-inspection.js");
  const { runInBackground } = await import("./github-budget.js");
  return {
    // GitHub okumaları arka plan payından (github-budget backgroundShare) düşer: kota dolarsa ön kontrol atlanır,
    // risk kapısı ve panelin etkileşimli istekleri için ayrılan pay tüketilmez.
    collect: (...args) => runInBackground(() => collectPreflightInputs(...args)),
    listEnvs: coolify.listEnvs,
    applicationSettings: coolify.applicationBuildSettings,
    patchApplication: coolify.patchApplicationFields,
    recordPort: async (userId, deploymentId, port) => {
      const { withUser } = await import("./db-context.js");
      await withUser(userId, (tx) => tx`UPDATE deployments SET port = ${port}, updated_at = NOW() WHERE id = ${deploymentId}`);
    },
    store: async (key, value) => {
      const { default: redisClient } = await import("../config/redis.js");
      await redisClient.set(key, JSON.stringify(value), { EX: STORE_TTL_SECONDS });
    },
    logger: console,
  };
}

const FIX_BODY = {
  port: (to) => ({ ports_exposes: String(to) }),
  buildPack: (to) => ({ build_pack: to }),
  startCommand: (to) => ({ start_command: to }),
  publishDirectory: (to) => ({ publish_directory: to }),
};

/**
 * @param {object} params
 * @param {string} params.uuid         Coolify uygulama kimliği
 * @param {object} params.application  Coolify uygulama kaydı (getApplication)
 * @param {object} params.deployment   { id, user_id, source_provider, repo_url, branch }
 * @param {"MANUAL"|"PUSH"} params.source
 * @returns {Promise<object|null>} saklanan özet; ön kontrol çalışmadıysa null
 * @throws {BuildPreflightBlockedError} yalnız enforce modunda ve elle başlatılan derlemede
 */
  const mode = preflightMode(env);
  if (mode === "off" || !deployment?.id || !application) return null;
  const io = deps ?? await defaultDeps();
  const short = String(deployment.id).slice(0, 8);
  let summary = null;
  try {
    const [inputs, envs] = await withTimeout(Promise.all([
      io.collect(deployment.user_id, {
        repoUrl: deployment.repo_url,
        source: String(deployment.source_provider || "PUBLIC").toLowerCase(),
        branch: application.git_branch || deployment.branch,
      io.listEnvs(uuid),
    ]), COLLECT_TIMEOUT_MS);

    const applied = [];
    if (preflightAutofixEnabled(env)) {
      for (const item of result.findings.filter((entry) => entry.severity === "fix")) {
        const body = FIX_BODY[item.fix.field]?.(item.fix.to);
        try {
          if (item.fix.field === "port") await io.recordPort(deployment.user_id, deployment.id, item.fix.to).catch((error) => io.logger.warn(`[build-preflight] port kaydı güncellenemedi: deployment=${short} ${error.message}`));
          applied.push(item.code);
        } catch (error) {
          io.logger.warn(`[build-preflight] otomatik düzeltme uygulanamadı: deployment=${short} code=${item.code} ${error.message}`);
        }
      }
    }
    // Uygulanamayan düzeltme kullanıcıya uyarı olarak gösterilir (ayarı kendisi değiştirebilsin).
    for (const item of result.findings) if (item.severity === "fix" && !applied.includes(item.code)) item.severity = "warn";
    summary = preflightSummary(result, { applied, mode });
    // Push ile gelen derleme kimse ekranda değilken başlar: engellemek sessiz kalır, bu yüzden yalnız uyarılır.
    if (summary.blocked && source !== "MANUAL") summary.blocked = false;
    summary.source = source;
    if (result.findings.length) {
      io.logger.log(`[build-preflight] deployment=${short} source=${source} codes=${result.findings.map((item) => `${item.code}:${item.severity}`).join(",")} applied=${applied.join(",") || "-"} blocked=${summary.blocked}`);
    }
    await io.store(preflightStoreKey(deployment.id), summary).catch((error) => io.logger.warn(`[build-preflight] sonuç saklanamadı: ${error.message}`));
  } catch (error) {
    // Okuma/zaman aşımı/sağlayıcı hatası: ön kontrol derlemeyi asla bu yüzden durdurmaz.
    io.logger.warn(`[build-preflight] atlandı: deployment=${short} reason=${String(error?.code || error?.name || "ERROR").replace(/[^A-Z0-9_]/gi, "").slice(0, 60)}`);
    return null;
  }
  if (summary?.blocked) throw new BuildPreflightBlockedError(summary);
  return summary;
}

export async function readBuildPreflight(deploymentId, { redis = null } = {}) {
  const client = redis ?? (await import("../config/redis.js")).default;
}
