/**
 * Gölge derleme tetikleyicisi (faz 1): bir müşterinin Coolify derlemesi bitince (finished/failed/cancelled)
 * aynı commit'i kendi motorumuza (engine) YALNIZ DERLETİR, hiçbir zaman yayınlamaz; amaç motor ile Coolify'ı karşılaştırmak.
 *
 * Müşteri akışını ASLA etkilemez: ateşle ve unut, 3 sn zaman aşımı, tüm hatalar tek yapısal log satırına yutulur,
 * tekrar deneme yok. ENGINE_SHADOW_ENABLED=true değilse hiçbir şey yapılmaz.
 *
 * Faz 1 sınırları (bilerek dar):
 *  - Yalnız git kaynaklı uygulama, https, build pack dockerfile/nixpacks/railpack (compose, image, static değil).
 *  - Derleme-zamanı ortam değişkeni olan proje atlanır (`has_build_env`): müşteri sırrı motora kopyalanmaz.
 *  - Motor yalnız kökte derler: base_directory "/" ve Dockerfile "/Dockerfile" dışı atlanır (`unsupported_layout`).
 *  - Özel depo: kısa ömürlü okuma belirteci üreten yardımcı yok ve yalnız source_provider PUBLIC ya da `git ls-remote` ile herkese açık doğrulanan github.com deposu (`private_no_token`).
 *  - nixpacks projeleri motorda Railpack ile derlenir (motorun tek buildpack'i); karşılaştırma bunu yansıtır.
 *  - Aynı anda en fazla 1 motor isteği (süreç içi); meşgulse bırakılır. ENGINE_SHADOW_SAMPLE ile örnekleme (0..1).
 * Belirteç (ENGINE_SHADOW_TOKEN) ve URL hiçbir log satırına girmez.
 */
import crypto from "node:crypto";
import sql from "../config/db.js";
import { buildDurationMs } from "./release-evidence.js";
import { CONTAINED_ERROR_RE } from "./abuse-signals/process-signatures.js";

const TIMEOUT_MS = 3000;
const MEMO_LIMIT = 5000;
const STATUS = { finished: "finished", failed: "failed", error: "failed", cancelled: "cancelled", "cancelled-by-user": "cancelled" };
const STRATEGY = { dockerfile: "dockerfile", nixpacks: "railpack", railpack: "railpack" };
const COMMIT = /^[0-9a-f]{7,64}$/i;
const BUILD_REF = /^[A-Za-z0-9_-]{6,100}$/;
// Süreç yeniden başlayınca eski derlemeler için Coolify/DB'ye yağmasın: yalnız yeni biten derleme.
const FRESH_MS = 15 * 60 * 1000;

export function shadowConfig(env = process.env) {
  const sample = Number(env.ENGINE_SHADOW_SAMPLE ?? 1);
  return {
    enabled: env.ENGINE_SHADOW_ENABLED === "true" && Boolean(env.ENGINE_SHADOW_URL) && Boolean(env.ENGINE_SHADOW_TOKEN),
    url: String(env.ENGINE_SHADOW_URL || "").replace(/\/+$/, ""),
    token: env.ENGINE_SHADOW_TOKEN || "",
    sample: Number.isFinite(sample) ? Math.min(1, Math.max(0, sample)) : 1,
  };
}

/** Engine iş yükü kimliği (a-z0-9-, <=40): dağıtım kimliğinin ilk 12 hanesi; kararlı, bu yüzden oluşturma idempotent. */
export const workloadId = (deploymentId) => `shadow-${String(deploymentId).replace(/-/g, "").slice(0, 12).toLowerCase()}`;

/** Saf uygunluk kararı. { ok:true, ... } ya da { ok:false, reason }. Ağ/DB yok. */
export function shadowEligibility({ deployment, app, builds, contained = false, now = Date.now() }) {
  const latest = builds?.[0];
  const status = STATUS[String(latest?.status || "").toLowerCase()];
  if (!status) return { ok: false, reason: "not_terminal", quiet: true };
  const finishedAt = Date.parse(latest.finished_at ?? "");
  if (!Number.isFinite(finishedAt) || now - finishedAt > FRESH_MS) return { ok: false, reason: "stale", quiet: true };
  const build = String(latest?.deployment_uuid || "");
  if (!BUILD_REF.test(build)) return { ok: false, reason: "no_build_ref" };
  if (!deployment || deployment.coolify_resource_kind === "SERVICE") return { ok: false, reason: "not_application" };
  if (contained || deployment.quarantined_at || deployment.service_status === "SUSPENDED") return { ok: false, reason: "suspended_or_quarantined" };
  const strategy = STRATEGY[String(app?.build_pack || deployment.build_pack || "").toLowerCase()];
  if (!strategy) return { ok: false, reason: "unsupported_build_pack" };
  if ((app?.base_directory || "/") !== "/" || (strategy === "dockerfile" && (app?.dockerfile_location || "/Dockerfile") !== "/Dockerfile")) {
    return { ok: false, reason: "unsupported_layout" };
  }
  let repo;
  try { repo = new URL(String(deployment.repo_url || "")); } catch { return { ok: false, reason: "no_git_source" }; }
  if (repo.protocol !== "https:" || repo.username || repo.password || repo.search || repo.hash) return { ok: false, reason: "not_https" };
  if (!["PUBLIC", "GITHUB", "GITLAB", "GITEA"].includes(String(deployment.source_provider || "").toUpperCase())) {
    return { ok: false, reason: "no_git_source" };
  }
  const branch = String(deployment.branch || "");
  if (!branch) return { ok: false, reason: "no_branch" };
  const commit = String(latest.commit || "");
  if (!COMMIT.test(commit)) return { ok: false, reason: "no_commit" };
  const ms = buildDurationMs(latest);
  if (ms === null) return { ok: false, reason: "no_duration" };
  return {
    ok: true, build, status, strategy, branch, commit,
    url: `${repo.origin}${repo.pathname.replace(/\/+$/, "").replace(/\.git$/i, "")}`,
    seconds: Math.round(ms / 100) / 10,
  };
}

/** Coolify env listesinde derleme zamanında görünen (is_buildtime) herhangi bir değişken var mı. */
export const hasBuildEnv = (envs) => (Array.isArray(envs) ? envs : []).some((env) => env && !env.is_preview && env.is_buildtime === true);

const sourceOf = (plan) => ({ kind: "git", url: plan.url, ref: plan.branch });
const specOf = (plan) => ({ strategy: plan.strategy });
export const sourceKey = (plan) => crypto.createHash("sha256").update(`${plan.url}\n${plan.branch}\n${plan.strategy}`).digest("hex").slice(0, 32);

/** POST /v1/workloads gövdesi (motor `id` alanını kullanır, `name` değil; deny_unknown_fields). */
export const workloadBody = (plan, deploymentId) => ({
  id: workloadId(deploymentId), replicas: 0, source: sourceOf(plan), spec: specOf(plan),
});
/** PATCH gövdesi: spec bütünüyle değişir, o yüzden strateji de gönderilir. */
export const patchBody = (plan) => ({ source: sourceOf(plan), spec: specOf(plan) });
export const shadowBuildBody = (plan, gitToken) => ({
  ref: plan.commit,
  external: { status: plan.status, seconds: plan.seconds },
  ...(gitToken ? { git_token: gitToken } : {}),
});

const defaultStore = {
  claim: async (deploymentId, build) => (await sql`SELECT * FROM engine_shadow_claim(${deploymentId}::uuid, ${build}::text)`)[0],
  record: (deploymentId, workload, key, result) => sql`SELECT engine_shadow_record(${deploymentId}::uuid, ${workload}::text, ${key}::text, ${result}::text)`,
};

async function call(config, fetchImpl, method, path, body) {
  const response = await fetchImpl(`${config.url}${path}`, {
    method, signal: AbortSignal.timeout(TIMEOUT_MS), redirect: "error",
    headers: { authorization: `Bearer ${config.token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, retryAfter: response.headers?.get?.("retry-after") ?? null };
}

/** Motor yanıtını kısa, sır içermeyen bir sonuç koduna çevirir. */
const outcome = (status) => (status === 202 ? "queued" : status === 429 ? "engine_busy" : `engine_${status}`);

/**
 * Bir terminal derlemeyi motora ilet. Asla fırlatmaz; tek log satırı yazar.
 * Dönüş: log satırındaki nesne (testler için); kapalıysa null.
 */
export function createShadowTrigger({
  env = process.env, fetchImpl = fetch, store = defaultStore, log = (line) => console.log(line),
  getEnvs, isPublicRepo = githubPublic, random = Math.random,
} = {}) {
  const memo = new Set();
  let inflight = false;
  const remember = (key) => { if (memo.size >= MEMO_LIMIT) memo.delete(memo.values().next().value); memo.add(key); };

  return async function trigger({ deployment, app, builds, skip = null, now }) {
    const config = shadowConfig(env);
    if (!config.enabled) return null;
    const emit = (fields) => { log(JSON.stringify({ event: "engine_shadow", deployment: deployment?.id, ...fields })); return fields; };
    try {
      const contained = CONTAINED_ERROR_RE.test(String(deployment?.last_error || ""));
      const plan = shadowEligibility({ deployment, app, builds, contained, ...(now ? { now } : {}) });
      if (plan.quiet) return null;
      const key = `${deployment?.id}:${builds?.[0]?.deployment_uuid}`;
      if (memo.has(key)) return null;
      if (!plan.ok) { remember(key); return emit({ result: "skipped", reason: plan.reason }); }
      const skipReason = skip?.();
      if (skipReason) { remember(key); return emit({ result: "skipped", reason: skipReason, build: plan.build }); }
      if (random() >= config.sample) { remember(key); return emit({ result: "skipped", reason: "sampled_out", build: plan.build }); }
      if (inflight) return emit({ result: "skipped", reason: "local_busy", build: plan.build });
      inflight = true;
      try {
        remember(key);
        if (hasBuildEnv(await getEnvs(deployment.coolify_app_uuid))) return emit({ result: "skipped", reason: "has_build_env", build: plan.build });
        // Faz 1: herkese açık depo (özel depo için okuma belirteci üreten yardımcı yok).
        if (String(deployment.source_provider).toUpperCase() !== "PUBLIC" && !(await isPublicRepo(deployment))) {
          return emit({ result: "skipped", reason: "private_no_token", build: plan.build });
        }
        const claim = await store.claim(deployment.id, plan.build);
        if (!claim?.claimed) return emit({ result: "skipped", reason: "already_sent", build: plan.build });
        const id = workloadId(deployment.id);
        const sk = sourceKey(plan);
        const fail = async (status) => { await store.record(deployment.id, null, null, outcome(status)); return emit({ result: "dropped", reason: outcome(status), build: plan.build }); };
        let patch = claim.engine_workload_id === id && claim.source_key !== sk;
        if (claim.engine_workload_id !== id) {
          const made = await call(config, fetchImpl, "POST", "/v1/workloads", workloadBody(plan, deployment.id));
          if (made.status === 409) patch = true; // başka bir kaynakla zaten var (DB kaydı kaybolmuş): kaynağı eşitle
          else if (made.status !== 201) return fail(made.status);
        }
        if (patch) {
          const patched = await call(config, fetchImpl, "PATCH", `/v1/workloads/${id}`, patchBody(plan));
          if (patched.status !== 200) return fail(patched.status);
        }
        await store.record(deployment.id, id, sk, "workload_ready");
        const queued = await call(config, fetchImpl, "POST", `/v1/workloads/${id}/shadow-builds`, shadowBuildBody(plan));
        await store.record(deployment.id, null, null, outcome(queued.status));
        return emit({ result: queued.status === 202 ? "queued" : "dropped", reason: outcome(queued.status), build: plan.build, retry_after: queued.retryAfter ?? undefined });
      } finally { inflight = false; }
    } catch (error) {
      // İleti yazılmaz: URL/belirteç sızdırabilir; yalnız tür ve kod.
      return emit({ result: "error", reason: error?.name === "TimeoutError" ? "timeout" : String(error?.code || error?.name || "error").slice(0, 60) });
    }
  };
}

/** Yalnız github.com https deposu; `git ls-remote` tabanlı yoklama (REST kotası harcanmaz). Her hata => herkese açık değil. */
async function githubPublic(deployment) {
  if (String(deployment.source_provider).toUpperCase() !== "GITHUB") return false;
  try {
    const { publicRepositoryViaGit } = await import("./github-lsremote.js");
    return (await publicRepositoryViaGit(deployment.repo_url))?.private === false;
  } catch { return false; }
}
