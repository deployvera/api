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

import { createHash } from "node:crypto";
import { dependencyPatchResult, evaluateBlankPortEnv, evaluateBuildPreflight, evaluateLearnedFixes, evaluateRepeatFailure, missingEnvNamesFromLog, preflightSummary } from "./build-preflight.js";
import { noteKey, revertNote, revertedKey, trialKey, trialRecord, TRIAL_TTL_SECONDS } from "./build-envfix-trial.js";
import { ENV_PORT_KEYS } from "./repository-port.js";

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
  // Port değişkeni tanımlı ama boş: konteynere PORT="" olarak geçer ve Dockerfile'daki ENV PORT'u ezer.
  const blankPortKeys = [...new Set(list.filter((env) => ENV_PORT_KEYS.includes(env.key) && String(env.value ?? "").trim() === "").map((env) => env.key))];
  return { envKeys: keys, envPort: port && port <= 65_535 ? port : null, loopbackEnvKeys: loopbackConnectionKeys(list), blankPortKeys };
}

/** Ayarlar + değişken adları ve değer özetleri: yalnız SHA-256 özeti döner/saklanır, değerler asla. */
export function configurationFingerprint(settings, envs) {
  const hash = (value) => createHash("sha256").update(String(value)).digest("hex");
  const list = (Array.isArray(envs) ? envs : []).filter((env) => env && !env.is_preview && typeof env.key === "string")
    .map((env) => [env.key, hash(env.value ?? "")]).sort((a, b) => a[0].localeCompare(b[0]));
  const { buildPack, port, isStatic, baseDirectory, dockerfileLocation, startCommand, publishDirectory, installCommand } = settings || {};
  return hash(JSON.stringify({ s: [buildPack, port, isStatic, baseDirectory, dockerfileLocation, startCommand, publishDirectory, installCommand || ""], e: list })).slice(0, 32);
}

const REPEAT_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

/** Önceki başarısız derlemeyi okuyup "değişiklik yoksa aynı hata" bulgularını üretir; okunamazsa boş döner. */
async function repeatFindings({ uuid, io, currentSha, envKeys, fingerprint, previous, settings = {} }) {
  if (!io.latestBuild) return [];
  try {
    const latest = await io.latestBuild(uuid);
    if (!latest || !["failed", "error"].includes(String(latest.status).toLowerCase())) return [];
    if (Date.now() - Date.parse(latest.created_at || 0) > REPEAT_WINDOW_MS) return [];
    const logs = await io.buildLogs(latest.deployment_uuid);
    let entries = logs;
    if (typeof logs === "string") { try { entries = JSON.parse(logs); } catch { /* düz metin */ } }
    const text = Array.isArray(entries) ? entries.map((entry) => entry?.output || "").join("\n") : String(logs || "");
    // Kod dışı, bilinen neden: ayar düzeltilir; "aynı hata tekrar eder" uyarısı yerine düzeltme gösterilir.
    const learned = evaluateLearnedFixes({ logText: text, settings, envKeys });
    if (learned.some((item) => item.severity === "fix")) return learned;
    const unchanged = Boolean(previous?.fingerprint && previous.fingerprint === fingerprint
      && Date.parse(previous.checkedAt || 0) <= Date.parse(latest.created_at || 0) + 60_000);
    // Elle düzeltilecek bilinen neden (ör. Dockerfile'da kilit dosyası): kesin çözüm uyarısı, tekrar-hata kuralının yanında gösterilir.
    return [...learned, ...evaluateRepeatFailure({
      latest, diagnosisCode: await io.diagnose(logs), missingEnv: missingEnvNamesFromLog(text), currentSha, envKeys, unchanged,
    })];
  } catch { return []; }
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

export async function defaultDeps() {
  const coolify = await import("./coolify.js");
  const { collectPreflightInputs } = await import("./repository-inspection.js");
  const { runInBackground } = await import("./github-budget.js");
  return {
    // GitHub okumaları arka plan payından (github-budget backgroundShare) düşer: kota dolarsa ön kontrol atlanır,
    // risk kapısı ve panelin etkileşimli istekleri için ayrılan pay tüketilmez.
    collect: (...args) => runInBackground(() => collectPreflightInputs(...args)),
    listEnvs: coolify.listEnvs,
    // Son derlemeler (iç Coolify API'si, GitHub kotası kullanmaz) ve son başarısız derlemenin logu (yalnız bellekte).
    latestBuild: async (uuid) => {
      const raw = await coolify.listApplicationDeployments(uuid, { skip: 0, take: 5 });
      const list = (Array.isArray(raw) ? raw : raw?.deployments ?? []).filter((build) => !["queued", "in_progress", "running"].includes(String(build.status).toLowerCase()));
      return list.sort((a, b) => Date.parse(b.created_at || 0) - Date.parse(a.created_at || 0))[0] ?? null;
    },
    buildLogs: async (buildUuid) => (await coolify.getDeployment(buildUuid))?.logs,
    diagnose: async (logs) => (await import("./build-failure-diagnosis.js")).buildFailureDiagnosis(logs).code,
    applicationSettings: coolify.applicationBuildSettings,
    patchApplication: coolify.patchApplicationFields,
    // Derleme zamanı değişkeni: Coolify yapılandırma farkı görür ve aynı commit'i yeniden DERLER (yamalı imajı yeniden kullanmaz).
    setBuildEnv: (uuid, key, value) => coolify.setEnv(uuid, key, value, { is_buildtime: true, is_runtime: false, is_literal: true }),
    // Değer korunur, yalnız "derleme zamanı" bayrağı kapanır (ör. NODE_ENV=production devDependencies'i kurdurmasın).
    setRuntimeEnv: (uuid, key, value) => coolify.setEnv(uuid, key, value, { is_buildtime: false, is_runtime: true }),
    // Nixpacks->Railpack denemesi kaydı (build-envfix-trial.js).
    recordTrial: async (uuid, record) => { const { default: redisClient } = await import("../config/redis.js"); await redisClient.set(trialKey(uuid), JSON.stringify(record), { EX: TRIAL_TTL_SECONDS }); },
    trialReverted: async (uuid) => { const { default: redisClient } = await import("../config/redis.js"); return Boolean(await redisClient.get(revertedKey(uuid))); },
    takeRevertNote: async (uuid) => { const { default: redisClient } = await import("../config/redis.js"); return Boolean(await redisClient.getDel(noteKey(uuid))); },
    recordPort: async (userId, deploymentId, port) => {
      const { withUser } = await import("./db-context.js");
      await withUser(userId, (tx) => tx`UPDATE deployments SET port = ${port}, updated_at = NOW() WHERE id = ${deploymentId}`);
    },
    readPrevious: async (key) => {
      const { default: redisClient } = await import("../config/redis.js");
      const raw = await redisClient.get(key);
      return raw ? JSON.parse(raw) : null;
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
  installCommand: (to) => ({ install_command: to }),
  buildCommand: (to) => ({ build_command: to }),
};
// Uygulama ayarı değil, Coolify yamasının okuduğu proje anahtarı (os-package-update.py).
const FIX_ENV = {
  dependencyPatch: (to) => ["DEPLOYVERA_DEPENDENCY_PATCH", to === "off" ? "0" : "1"],
  env: (to, fix) => [fix.key, String(to)],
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
export async function runBuildPreflight({ uuid, application, deployment, source = "MANUAL", currentSha = null, env = process.env, deps = null }) {
  const mode = preflightMode(env);
  if (mode === "off" || !deployment?.id || !application) return null;
  const io = deps ?? await defaultDeps();
  const short = String(deployment.id).slice(0, 8);
  let summary = null;
  try {
    let repoSkipped = null;
    const [inputs, envs] = await withTimeout(Promise.all([
      // Depo okunamazsa (GitHub kotası, ağ) depo kuralları atlanır; geçmişe dayalı tekrar kuralı yine çalışır.
      io.collect(deployment.user_id, {
        repoUrl: deployment.repo_url,
        source: String(deployment.source_provider || "PUBLIC").toLowerCase(),
        branch: application.git_branch || deployment.branch,
      }).catch((error) => { repoSkipped = String(error?.code || error?.name || "ERROR").replace(/[^A-Z0-9_]/gi, "").slice(0, 60); return null; }),
      io.listEnvs(uuid),
    ]), COLLECT_TIMEOUT_MS);
    const settings = { ...io.applicationSettings(application), startCommand: application.start_command || "", installCommand: application.install_command || "", buildCommand: application.build_command || "" };
    const facts = envFacts(envs);
    const { blankPortKeys, ...ruleFacts } = facts;
    const result = inputs?.detection ? evaluateBuildPreflight({ ...inputs, settings, ...ruleFacts }) : { findings: [], blocked: false };
    // Depo okunamasa da çalışır: yalnız değişken adları ve boş/dolu bilgisine bakar.
    result.findings.push(...evaluateBlankPortEnv({ blankPortKeys, port: settings.port }));
    if (!inputs?.detection) io.logger.warn(`[build-preflight] depo kuralları atlandı: deployment=${short} reason=${repoSkipped || "NO_INPUTS"}`);
    const fingerprint = configurationFingerprint(settings, envs);
    const previous = io.readPrevious ? await io.readPrevious(preflightStoreKey(deployment.id)).catch(() => null) : null;
    result.findings.push(...await repeatFindings({ uuid, io, currentSha, envKeys: facts.envKeys, fingerprint, previous, settings }));
    result.blocked = result.findings.some((item) => item.severity === "block");

    // Geri alınmış Railpack denemesi 7 gün tekrarlanmaz; kullanıcıya ne olduğu söylenir.
    if (await io.trialReverted?.(uuid).catch(() => false)) {
      for (const item of result.findings) if (item.severity === "fix" && item.fix?.env) item.severity = "warn";
    }
    if (await io.takeRevertNote?.(uuid).catch(() => false)) result.findings.push(revertNote());
    const applied = [];
    if (preflightAutofixEnabled(env)) {
      for (const item of result.findings.filter((entry) => entry.severity === "fix")) {
        const body = FIX_BODY[item.fix.field]?.(item.fix.to);
        const envFix = FIX_ENV[item.fix.field]?.(item.fix.to, item.fix);
        const runtimeOnly = item.fix.field === "envRuntimeOnly" ? envs.find((env) => !env.is_preview && env.key === item.fix.key) : null;
        if (!body && !envFix && !runtimeOnly) continue;
        try {
          if (envFix) await io.setBuildEnv(uuid, ...envFix);
          else if (runtimeOnly) await io.setRuntimeEnv(uuid, runtimeOnly.key, runtimeOnly.value ?? "");
          else await io.patchApplication(uuid, body);
          if (item.fix.env) {
            await io.setBuildEnv(uuid, item.fix.env.key, item.fix.env.value);
            const existing = envs.find((entry) => !entry.is_preview && entry.key === item.fix.env.key);
            await io.recordTrial?.(uuid, trialRecord({ from: item.fix.from, to: item.fix.to, key: item.fix.env.key, existing }));
          }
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
    summary.fingerprint = fingerprint;
    // Ağır derleme sinyalleri (yalnız kod): panel derleme sürerken "neden uzun sürüyor" diye gösterir.
    summary.buildSignals = Array.isArray(inputs?.detection?.buildSignals) ? inputs.detection.buildSignals : [];
    if (currentSha) summary.commit = String(currentSha).slice(0, 40);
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

export const securityPatchKey = (deploymentId) => `build-security-patch:${deploymentId}`;

/** Yayına çıkan derlemenin günlüğünden otomatik güvenlik yaması sonucunu saklar (yalnız sayılar). Hata dışarı sızmaz. */
export async function recordSecurityPatch(deploymentId, uuid, { deps = null } = {}) {
  if (!deploymentId || !uuid) return null;
  try {
    const io = deps ?? await (async () => {
      const coolify = await import("./coolify.js");
      const { default: redisClient } = await import("../config/redis.js");
      return {
        latestBuild: async (appUuid) => {
          const raw = await coolify.listApplicationDeployments(appUuid, { skip: 0, take: 5 });
          const list = (Array.isArray(raw) ? raw : raw?.deployments ?? []).filter((build) => String(build.status).toLowerCase() === "finished");
          return list.sort((a, b) => Date.parse(b.created_at || 0) - Date.parse(a.created_at || 0))[0] ?? null;
        },
        buildLogs: async (buildUuid) => (await coolify.getDeployment(buildUuid))?.logs,
        redis: redisClient,
      };
    })();
    const latest = await io.latestBuild(uuid);
    if (!latest?.deployment_uuid) return null;
    let entries = await io.buildLogs(latest.deployment_uuid);
    if (typeof entries === "string") { try { entries = JSON.parse(entries); } catch { /* düz metin */ } }
    const text = Array.isArray(entries) ? entries.map((entry) => entry?.output || "").join("\n") : String(entries || "");
    const result = dependencyPatchResult(text);
    if (!result || (!result.app && !result.os && !result.runtime)) { await io.redis.del(securityPatchKey(deploymentId)); return null; }
    const value = { ...result, commit: String(latest.commit || "").slice(0, 40) || null, at: latest.created_at || new Date().toISOString() };
    await io.redis.set(securityPatchKey(deploymentId), JSON.stringify(value), { EX: STORE_TTL_SECONDS * 4 });
    return value;
  } catch (error) {
    console.warn(`[security-patch] kayıt atlandı: deployment=${String(deploymentId).slice(0, 8)} ${error?.code ?? error?.message ?? error}`);
    return null;
  }
}

/** "Ne yaptık" satırı: son yayında otomatik kapatılan açıklar (yalnız uygulanmış yama; rapor modu gösterilmez). */
export function securityPatchFinding(record) {
  if (!record) return null;
  const parts = { tr: [], en: [] };
  if (record.app > 0) {
    parts.tr.push(`${record.vulnsFixed > 0 ? `${record.vulnsFixed} güvenlik açığı otomatik kapatıldı: ` : ""}${record.app} npm paketi aynı ana sürüm içinde güvenli sürüme güncellendi`);
    parts.en.push(`${record.vulnsFixed > 0 ? `${record.vulnsFixed} vulnerabilities closed automatically: ` : ""}${record.app} npm packages updated to a safe version within the same major`);
  }
  const system = (record.os || 0) + (record.runtime || 0);
  if (system > 0) {
    parts.tr.push(`${system} sistem paketi güvenlik güncellemesi aldı`);
    parts.en.push(`${system} system packages received security updates`);
  }
  if (!parts.tr.length) return null;
  return {
    code: "security_patch_applied", severity: "fix", applied: true,
    message: {
      tr: `${parts.tr.join("; ")}. Yalnız yayındaki imaj güncellendi, deponuza dokunulmadı. Kapatmak için proje ayarlarındaki “Otomatik güvenlik yamaları” anahtarını kapatın.`,
      en: `${parts.en.join("; ")}. Only the running image changed; your repository was not touched. To turn this off, switch off “Automatic security patches” in the project settings.`,
    },
  };
}

/** Panel için son ön kontrol sonucu + son yayının güvenlik yaması satırı (sahiplik denetimi çağıranda yapılır). */
export async function readBuildPreflight(deploymentId, { redis = null } = {}) {
  const client = redis ?? (await import("../config/redis.js")).default;
  const [raw, patchRaw] = await Promise.all([client.get(preflightStoreKey(deploymentId)), client.get(securityPatchKey(deploymentId)).catch(() => null)]);
  let summary = null;
  if (raw) { try { summary = JSON.parse(raw); } catch { summary = null; } }
  let patch = null;
  if (patchRaw) { try { patch = securityPatchFinding(JSON.parse(patchRaw)); } catch { patch = null; } }
  if (!patch) return summary;
  return { ...(summary ?? { checkedAt: null, mode: null, blocked: false }), findings: [...(summary?.findings ?? []), patch] };
}
