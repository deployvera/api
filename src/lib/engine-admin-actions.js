/**
 * Motor yönetim arayüzünün YAZMA uçları (sunucudan sunucuya):
 *   POST /internal/engine/admin/unlock   e-posta + TOTP -> 10 dk'lık yönetici onayı
 *   POST /internal/engine/admin/actions  X-Admin-Grant ile müşteri projesinde panel işlemi
 *
 * Kapı engine-owner-lookup ile aynı (Traefik'ten gelen ve belirteçsiz istek 404). İş mantığı YOK:
 * her işlem deployments.js'deki mevcut fonksiyonu projenin gerçek sahibinin kimliğiyle çağırır.
 * Saf mantık burada; veritabanı, Redis, TOTP ve dağıtım işlevleri enjekte edilir.
 *
 * Yanıtlar res.send ile yazılır: index.js'deki res.json sarmalayıcısı 4xx/5xx gövdesinden
 * `error` alanını siler, sözleşme ise hatayı o alanda taşır.
 */
import crypto from "node:crypto";
import { engineGate } from "./engine-owner-lookup.js";

export const GRANT_TTL_SECONDS = 10 * 60;
/** Her başarısız kilit açma en az bu kadar sürer: hesabın var olup olmadığı süreden okunmasın. */
export const UNLOCK_FAILURE_FLOOR_MS = 750;

const UUID_RE = /^[a-z0-9]{20,32}$/;
const GRANT_RE = /^[A-Za-z0-9_-]{43}$/;
const ENV_KEY_RE = /^[A-Z_][A-Z0-9_]*$/i;
const BUILD_ID_RE = /^[a-z0-9_-]{6,100}$/i;

const grantKey = (grant) => `engine-admin:grant:${crypto.createHash("sha256").update(grant).digest("hex")}`;

const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const hasOnly = (object, allowed) => Object.keys(object).every((key) => allowed.includes(key));

/** İşlem adı -> params doğrulayıcı (bilinmeyen alan yok). */
const none = (p) => hasOnly(p, []);
const PARAMS = {
  deploy: none,
  restart: none,
  stop: none,
  start: none,
  rollback_options: none,
  set_auto_deploy: (p) => hasOnly(p, ["enabled"]) && typeof p.enabled === "boolean",
  set_branch: (p) => hasOnly(p, ["branch"]) && typeof p.branch === "string" && p.branch.trim().length > 0 && p.branch.length <= 100,
  env_set: (p) => hasOnly(p, ["key", "value", "buildTime"]) && typeof p.key === "string" && ENV_KEY_RE.test(p.key)
    && typeof p.value === "string" && (p.buildTime === undefined || typeof p.buildTime === "boolean"),
  env_remove: (p) => hasOnly(p, ["key"]) && typeof p.key === "string" && ENV_KEY_RE.test(p.key),
  rollback: (p) => hasOnly(p, ["buildId"]) && typeof p.buildId === "string" && BUILD_ID_RE.test(p.buildId),
};
const knownAction = (action) => typeof action === "string" && Object.hasOwn(PARAMS, action);

/** ENGINE_ADMIN_ACTION_TOKEN; salt okunur sahip belirteciyle aynıysa yok sayılır (değer yazılmaz). */
export function createAdminActionToken(env = process.env, log = console) {
  let warned = false;
  return () => {
    const token = String(env.ENGINE_ADMIN_ACTION_TOKEN ?? "");
    if (token && token === env.ENGINE_OWNER_LOOKUP_TOKEN) {
      if (!warned) log.warn("[engine-admin] ENGINE_ADMIN_ACTION_TOKEN, ENGINE_OWNER_LOOKUP_TOKEN ile aynı; yazma uçları kapalı");
      warned = true;
      return "";
    }
    return token;
  };
}

/** uuid -> { deploymentId, userId }; yalnız platformun bildiği APPLICATION dağıtımları. */
export function createResourceResolver({ lookupOwners, withUser }) {
  return async (uuid) => {
    const owner = (await lookupOwners([uuid])).find((row) => row.kind === "application");
    if (!owner) return null;
    const [row] = await withUser(owner.user_id, (tx) => tx`
      SELECT id FROM deployments WHERE coolify_app_uuid = ${uuid} AND coolify_resource_kind = 'APPLICATION'`);
    return row ? { deploymentId: row.id, userId: owner.user_id } : null;
  };
}

const send = (res, status, body) =>
  res.status(status).set("Cache-Control", "no-store").type("application/json").send(JSON.stringify(body));

/** rate-limit.js'in 429 yanıtını sözleşme biçimine çevirir. */
const limited = (limiter, onReject) => (req, res, next) => limiter(req, {
  set: (...args) => res.set(...args),
  status: () => ({ json: async () => { await onReject?.(req); return send(res, 429, { error: "RATE_LIMITED" }); } }),
}, next);

const jsonBody = (parse, onError) => (req, res, next) => parse(req, res, (error) => (error ? onError(res) : next()));

/** Hata -> sözleşme yanıtı. Coolify/motor hata metni asla dışarı çıkmaz (gönderilen değeri geri yansıtabilir). */
function failure(error) {
  const reply = (status, code, message) => ({ status, code, body: message ? { error: code, message } : { error: code } });
  const code = String(error?.code ?? "");
  // DeployError `name` atamaz; sınıf adından tanınır (bu modül deployments.js'i içe almaz).
  const kind = error?.name && error.name !== "Error" ? error.name : error?.constructor?.name;
  if (kind === "DeployError") {
    if (code === "DEPLOYMENT_NOT_FOUND") return reply(404, "UNKNOWN_RESOURCE");
    if (code === "GITHUB_RATE_LIMITED") return reply(429, "RATE_LIMITED");
    if (/_(UNAVAILABLE|UNREACHABLE|TIMEOUT)$/.test(code) && !code.startsWith("ROLLBACK_")) return reply(502, "UPSTREAM");
    return reply(/(_INVALID|_NOT_FOUND|_RESERVED|ENV_DATABASE_PROTOCOL)$/.test(code) ? 422 : 409, code, error.message);
  }
  if (["GitLabError", "GiteaOAuthError", "PublicGitError", "ComposeRejectedError"].includes(kind)) {
    return reply(409, code || "SOURCE_ERROR", "Git kaynağı işlemi reddetti");
  }
  if (kind === "CoolifyError" && code === "BUILD_IN_PROGRESS") return reply(409, code, "Bu uygulamada işlem sürüyor");
  if (kind === "CoolifyError" && ["DEPLOYMENT_POLICY_BLOCKED", "BUILD_PREFLIGHT_BLOCKED"].includes(code)) {
    return reply(422, code, "Derleme güvenlik ya da ön kontrol kuralına takıldı; ayrıntı panelde");
  }
  return reply(502, "UPSTREAM");
}

export function createEngineAdminActionMiddlewares({
  getToken, json, rateLimit, redis, accounts, mfa, resolveResource, audit, ops,
  // Doluysa onay başlığı olmayan istek bu yönetici adına çalışır (motor ekranı yalnız VPN'den açılıyorsa). Boş: TOTP onayı şart.
  noUnlockUserId = "",
  floorMs = UNLOCK_FAILURE_FLOOR_MS, log = console,
}) {
  const auditSafe = async (req, action, meta) => {
    try { await audit(req, action, meta); }
    catch (error) { log.warn(`[engine-admin] denetim kaydı yazılamadı (${action}): ${error?.code ?? error?.name}`); }
  };
  const logError = (where, error) => log.warn(`[engine-admin] ${where}: ${error?.name} ${error?.code ?? ""} ${error?.status ?? ""}`);

  /** Hâlâ etkin yönetici ve TOTP açık mı (auth_user_role yalnız ACTIVE hesaba rol döndürür). */
  const stillAdmin = async (userId) => (await accounts.role(userId)) === "admin" && (await mfa.getState(userId)).enabled;

  // ------------------------------------------------------------- kilit açma
  const unlock = async (req, res) => {
    const startedAt = Date.now();
    const deny = async () => {
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, startedAt + floorMs - Date.now())));
      return send(res, 401, { error: "INVALID" });
    };
    try {
      const body = req.body;
      if (!isPlainObject(body) || !hasOnly(body, ["email", "code"]) || typeof body.email !== "string"
        || body.email.length > 254 || typeof body.code !== "string" || !/^\d{6}$/.test(body.code)) return await deny();
      const account = await accounts.findByEmail(body.email.trim());
      if (!account || !(await stillAdmin(account.id))) return await deny();
      req.admin = { id: account.id };
      try {
        await mfa.verify(account.id, body.code);
      } catch (error) {
        if (!String(error?.code).startsWith("MFA_")) throw error;
        await auditSafe(req, "ENGINE_ADMIN_UNLOCK_FAILED", { detail: { success: false, reason: error.code } });
        return await deny();
      }
      // Kayıtsız onay bırakılmaz: denetim yazılamazsa onay hiç üretilmez.
      await audit(req, "ENGINE_ADMIN_UNLOCK", { detail: { success: true } });
      const grant = crypto.randomBytes(32).toString("base64url");
      await redis.set(grantKey(grant), String(account.id), { EX: GRANT_TTL_SECONDS });
      return send(res, 200, { grant, expiresAt: new Date(Date.now() + GRANT_TTL_SECONDS * 1000).toISOString() });
    } catch (error) {
      logError("unlock", error);
      return send(res, 502, { error: "UPSTREAM" });
    }
  };

  // --------------------------------------------------------------- işlemler
  const actionName = (req) => (knownAction(req.body?.action) ? req.body.action.toUpperCase() : "UNKNOWN");

  const requireGrant = async (req, res, next) => {
    const locked = () => send(res, 401, { error: "LOCKED" });
    try {
      const grant = String(req.headers["x-admin-grant"] ?? "");
      const userId = GRANT_RE.test(grant) ? await redis.get(grantKey(grant)) : (!grant && noUnlockUserId) || null;
      if (!userId) return locked();
      req.admin = { id: userId };
      if (!(await stillAdmin(userId))) {
        if (grant) await redis.del(grantKey(grant));
        await auditSafe(req, `ENGINE_ADMIN_${actionName(req)}`, { detail: { success: false, code: "LOCKED" } });
        return locked();
      }
      return next();
    } catch (error) {
      logError("grant", error);
      return send(res, 502, { error: "UPSTREAM" });
    }
  };

  /** Panel env akışı: kaydet; yalnız çalışma anı değişikliğiyse yeniden derlemeden uygula. */
  const applyEnv = async (userId, id, applyMode, saved) => {
    if (applyMode !== "RESTART") {
      return { message: `${saved}; etkili olması için yeniden dağıtın`, data: { applyMode, applied: false } };
    }
    try {
      await ops.applyRuntimeEnvironment(userId, id);
      return { message: `${saved}; uygulama yeniden başlatılıyor`, data: { applyMode, applied: true } };
    } catch (error) {
      logError("env uygulama", error);
      // Değişken yazıldı; yalnız uygulama adımı başarısız.
      return { message: `${saved}; uygulanamadı (${failure(error).code}), sonra yeniden başlatın`, data: { applyMode, applied: false } };
    }
  };

  const RUN = {
    deploy: async (userId, id) => { await ops.deploy(userId, id); return { message: "Derleme başlatıldı" }; },
    restart: async (userId, id) => { await ops.control(userId, id, "restart", { byUser: true }); return { message: "Yeniden başlatılıyor" }; },
    stop: async (userId, id) => { await ops.control(userId, id, "stop", { byUser: true }); return { message: "Durduruldu" }; },
    start: async (userId, id) => { await ops.control(userId, id, "start", { byUser: true }); return { message: "Başlatılıyor" }; },
    set_auto_deploy: async (userId, id, { enabled }) => {
      await ops.setAutoDeploy(userId, id, enabled);
      return { message: enabled ? "Otomatik dağıtım açıldı" : "Otomatik dağıtım kapatıldı" };
    },
    set_branch: async (userId, id, { branch }) => {
      const current = await ops.findDeployment(userId, id);
      if (!current) throw Object.assign(new Error("Dağıtım bulunamadı"), { name: "DeployError", code: "DEPLOYMENT_NOT_FOUND" });
      await ops.updateDeployment(userId, id, { name: current.name, repoUrl: current.repo_url, branch });
      return { message: "Dal değiştirildi; yayına almak için dağıtın" };
    },
    env_set: async (userId, id, { key, value, buildTime }) => {
      const { applyMode } = await ops.setEnvVar(userId, id, key, value, buildTime);
      return applyEnv(userId, id, applyMode, "Değişken kaydedildi");
    },
    env_remove: async (userId, id, { key }) => {
      // listEnv değerleri de döndürür; yalnız kimlik ve derleme işareti kullanılır.
      const matches = (await ops.listEnv(userId, id)).filter((env) => env.key === key);
      if (!matches.length) throw Object.assign(new Error("Ortam değişkeni bulunamadı"), { name: "DeployError", code: "ENV_NOT_FOUND" });
      for (const env of matches) await ops.removeEnvVar(userId, id, env.uuid);
      return applyEnv(userId, id, matches.some((env) => env.is_buildtime) ? "REBUILD" : "RESTART", "Değişken silindi");
    },
    rollback: async (userId, id, { buildId }) => { await ops.rollbackBuild(userId, id, buildId); return { message: "Eski sürüme dönülüyor" }; },
    rollback_options: async (userId, id) => ({
      message: "Geri dönülebilecek sürümler",
      data: {
        options: (await ops.listRollbackOptions(userId, id)).filter((o) => !o.isCurrent && o.buildId).map((o) => ({
          buildId: o.buildId, commit: o.commit, message: o.message ?? "", createdAt: o.createdAt ?? null,
        })),
      },
    }),
  };

  const act = async (req, res) => {
    const body = req.body;
    const name = `ENGINE_ADMIN_${actionName(req)}`;
    const meta = { targetType: "deployment", targetId: null, detail: {} };
    const finish = async (status, payload, code) => {
      await auditSafe(req, name, { ...meta, detail: { ...meta.detail, success: status === 200, ...(code ? { code } : {}) } });
      return send(res, status, payload);
    };
    try {
      if (!isPlainObject(body) || !hasOnly(body, ["uuid", "action", "params"]) || typeof body.uuid !== "string"
        || !UUID_RE.test(body.uuid) || !isPlainObject(body.params)) {
        return await finish(422, { error: "INVALID_REQUEST", message: "Geçersiz istek" }, "INVALID_REQUEST");
      }
      const { uuid, action, params } = body;
      meta.detail = { uuid };
      if (!knownAction(action)) return await finish(422, { error: "UNKNOWN_ACTION", message: "Bilinmeyen işlem" }, "UNKNOWN_ACTION");
      if (!PARAMS[action](params)) return await finish(422, { error: "INVALID_PARAMS", message: "Geçersiz parametre" }, "INVALID_PARAMS");

      const resource = await resolveResource(uuid);
      if (!resource) return await finish(404, { error: "UNKNOWN_RESOURCE" }, "UNKNOWN_RESOURCE");
      meta.targetId = resource.deploymentId;
      meta.detail = { uuid, userId: resource.userId, ...(params.key ? { key: params.key } : {}) };

      // Panelin hassas işlem kapısı gibi: denetim yazılamıyorsa işlem yapılmaz.
      await audit(req, "ENGINE_ADMIN_ACTION_AUTHORIZED", { ...meta, detail: { ...meta.detail, action } });
      const result = await RUN[action](resource.userId, resource.deploymentId, params);
      return await finish(200, { ok: true, message: result.message, data: result.data ?? {} });
    } catch (error) {
      const mapped = failure(error);
      if (mapped.status === 502) logError(name, error);
      return await finish(mapped.status, mapped.body, mapped.code);
    }
  };

  const limit = (name, max, windowSeconds, keyFrom, onReject) =>
    limited(rateLimit({ name, max, windowSeconds, keyFrom }), onReject);
  const gate = (name, parser, ...handlers) => {
    const chain = engineGate({ getToken, rateLimiter: limit(name, 120, 60, () => "engine"), json: parser }, handlers.pop());
    chain.splice(-1, 0, ...handlers);
    return chain;
  };

  return {
    unlock: gate(
      "engine-admin-unlock-gate",
      jsonBody(json, (res) => send(res, 401, { error: "INVALID" })),
      limit("engine-admin-unlock-all", 30, 900, () => "engine"),
      limit("engine-admin-unlock-email", 5, 900, (req) => String(req.body?.email ?? "").trim().toLowerCase() || "missing-email"),
      unlock,
    ),
    actions: gate(
      "engine-admin-actions-gate",
      jsonBody(json, (res) => send(res, 422, { error: "INVALID_REQUEST", message: "Geçersiz istek" })),
      requireGrant,
      limit("engine-admin-actions", 60, 600, (req) => req.admin.id, (req) =>
        auditSafe(req, `ENGINE_ADMIN_${actionName(req)}`, { detail: { success: false, code: "RATE_LIMITED" } })),
      act,
    ),
  };
}
