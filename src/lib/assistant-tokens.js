import crypto from "node:crypto";

/**
 * Veyra asistan jetonu: yalnız /api/assistant/v1 altındaki salt okunur uçlarda
 * geçerli, bir hesaba ve açık bir dağıtım listesine bağlı, süreli ve iptal
 * edilebilir bir sırdır. Düz metin yalnız oluşturma yanıtında bir kez görünür;
 * veritabanında yalnız sha256 özeti ve kısa bir görüntüleme öneki saklanır.
 *
 * Oturum JWT'si ile karıştırılmaz: bu dosyadaki ara katman yalnız `dvra_`
 * biçimli Bearer değerini kabul eder, çerezlere hiç bakmaz; oturum
 * ara katmanı (lib/session.js) ise `dvra_` değerini açıkça reddeder.
 */

export const TOKEN_SCHEME = "dvra_";
export const TOKEN_RANDOM_BYTES = 32;
export const TOKEN_DISPLAY_PREFIX_LENGTH = 10;
export const DEFAULT_EXPIRY_DAYS = 30;
export const MAX_EXPIRY_DAYS = 90;
export const MAX_ACTIVE_TOKENS = 5;
export const MAX_DEPLOYMENTS_PER_TOKEN = 20;
export const NAME_MAX_LENGTH = 80;
export const TOUCH_INTERVAL_MS = 60_000;
const TOUCH_CACHE_LIMIT = 10_000;

// 32 bayt base64url = 43 karakter. Biçimi kesin doğrulamak, JWT gibi başka
// değerlerin veritabanı aramasına hiç ulaşmamasını sağlar.
const TOKEN_SHAPE = /^dvra_[A-Za-z0-9_-]{43}$/;
const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]/;

const STATUS_BY_CODE = {
  ASSISTANT_TOKEN_REQUIRED: 401,
  ASSISTANT_TOKEN_INVALID: 401,
  ASSISTANT_TOKEN_EXPIRED: 401,
  ASSISTANT_TOKEN_REVOKED: 401,
  ASSISTANT_ACCOUNT_INACTIVE: 401,
  ASSISTANT_TOKEN_NAME_INVALID: 400,
  ASSISTANT_TOKEN_DEPLOYMENTS_INVALID: 400,
  ASSISTANT_TOKEN_EXPIRY_INVALID: 400,
  ASSISTANT_TOKEN_ALLOW_LOGS_INVALID: 400,
  ASSISTANT_TOKEN_DEPLOYMENT_INVALID: 400,
  ASSISTANT_TOKEN_ADMIN_FORBIDDEN: 403,
  ASSISTANT_TOKEN_ADMIN_REQUIRED: 403,
  ASSISTANT_TOKEN_ACCOUNT_INACTIVE: 403,
  ASSISTANT_TOKEN_LIMIT: 409,
  ASSISTANT_TOKEN_NOT_FOUND: 404,
  ASSISTANT_LOGS_NOT_PERMITTED: 403,
};

export class AssistantTokenError extends Error {
  constructor(code) {
    super(code);
    this.name = "AssistantTokenError";
    this.code = code;
    this.status = STATUS_BY_CODE[code] ?? 400;
  }
}

export const hashToken = (token) => crypto.createHash("sha256").update(String(token)).digest("hex");

export function isAssistantTokenShape(value) {
  return typeof value === "string" && TOKEN_SHAPE.test(value);
}

/** Yeni jeton: düz metin yalnız çağırana döner, saklanacak olan özet ve önektir. */
export function generateToken() {
  const token = `${TOKEN_SCHEME}${crypto.randomBytes(TOKEN_RANDOM_BYTES).toString("base64url")}`;
  return { token, hash: hashToken(token), prefix: token.slice(0, TOKEN_DISPLAY_PREFIX_LENGTH) };
}

export function bearerValue(header) {
  const match = /^Bearer ([^\s]+)$/.exec(String(header ?? ""));
  return match ? match[1] : null;
}

/** Oturum ara katmanı için: Bearer değeri bir asistan jetonu mu (biçimi ne olursa olsun)? */
export function carriesAssistantScheme(header) {
  return bearerValue(header)?.startsWith(TOKEN_SCHEME) === true;
}

/** İstek gövdesini doğrular; geçersizse AssistantTokenError fırlatır. */
export function parseCreateInput(body) {
  const input = body && typeof body === "object" && !Array.isArray(body) ? body : {};

  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!name || name.length > NAME_MAX_LENGTH || CONTROL_CHARACTERS.test(name)) {
    throw new AssistantTokenError("ASSISTANT_TOKEN_NAME_INVALID");
  }

  const ids = input.deploymentIds;
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > MAX_DEPLOYMENTS_PER_TOKEN
    || !ids.every((id) => typeof id === "string" && UUID_SHAPE.test(id))) {
    throw new AssistantTokenError("ASSISTANT_TOKEN_DEPLOYMENTS_INVALID");
  }
  const deploymentIds = [...new Set(ids.map((id) => id.toLowerCase()))];

  const rawDays = input.expiresInDays;
  const expiresInDays = rawDays === undefined ? DEFAULT_EXPIRY_DAYS : rawDays;
  if (!Number.isInteger(expiresInDays) || expiresInDays < 1 || expiresInDays > MAX_EXPIRY_DAYS) {
    throw new AssistantTokenError("ASSISTANT_TOKEN_EXPIRY_INVALID");
  }

  // Günlük okuma yetkisi yalnızca açıkça `true` ile verilir; varsayılan kapalı.
  const allowLogs = input.allowLogs === undefined ? false : input.allowLogs;
  if (typeof allowLogs !== "boolean") throw new AssistantTokenError("ASSISTANT_TOKEN_ALLOW_LOGS_INVALID");

  return { name, deploymentIds, expiresInDays, allowLogs };
}

/**
 * Veritabanından gelen kaydın kullanılabilir olup olmadığına karar verir.
 * Bilinmeyen, süresi dolmuş, iptal edilmiş jeton ve etkin olmayan (ya da
 * yönetici) hesap ayrı, kararlı hata kodlarıyla reddedilir.
 */
export function evaluateTokenRecord(record, now = Date.now()) {
  if (!record) return { ok: false, code: "ASSISTANT_TOKEN_INVALID" };
  if (record.revoked_at) return { ok: false, code: "ASSISTANT_TOKEN_REVOKED" };
  if (!record.expires_at || new Date(record.expires_at).getTime() <= now) {
    return { ok: false, code: "ASSISTANT_TOKEN_EXPIRED" };
  }
  // Platform jetonu (migration 197) yalnız etkin bir yöneticiye aittir; kullanıcı jetonu yönetici hesabında geçmez.
  const platform = record.scope === "platform";
  if (record.user_status !== "ACTIVE" || (platform ? record.user_role !== "admin" : record.user_role === "admin")) {
    return { ok: false, code: "ASSISTANT_ACCOUNT_INACTIVE" };
  }
  return {
    ok: true,
    principal: {
      tokenId: record.token_id,
      userId: record.user_id,
      scope: platform ? "platform" : "user",
      allowLogs: platform ? false : record.allow_logs === true,
      deploymentIds: new Set((record.deployment_ids ?? []).map((id) => String(id).toLowerCase())),
      lastUsedAt: record.last_used_at ? new Date(record.last_used_at).getTime() : null,
    },
  };
}

const ERROR_CODES = new Set(Object.keys(STATUS_BY_CODE));

/** PL/pgSQL `RAISE EXCEPTION '<KOD>'` mesajını alan hatasına çevirir; ham veritabanı metni sızmaz. */
function translateDatabaseError(error) {
  const code = String(error?.message ?? "");
  return ERROR_CODES.has(code) ? new AssistantTokenError(code) : error;
}

const iso = (value) => (value ? new Date(value).toISOString() : null);
const toListItem = (row) => ({
  id: row.id,
  name: row.name,
  prefix: row.token_prefix,
  createdAt: iso(row.created_at),
  expiresAt: iso(row.expires_at),
  lastUsedAt: iso(row.last_used_at),
  revokedAt: iso(row.revoked_at),
  allowLogs: row.allow_logs === true,
  deploymentIds: row.deployment_ids ?? [],
});

/**
 * Veri erişimi. Sahip bağlamındaki okuma/yazmalar `withUser` (RLS), kimlik
 * doğrulama araması ise dar SECURITY DEFINER fonksiyonu üzerinden yapılır.
 */
export function makeAssistantTokenStore({ sql, withUser }) {
  return {
    async create(userId, input) {
      const { token, hash, prefix } = generateToken();
      let row;
      try {
        [row] = await withUser(userId, (tx) => tx`
          SELECT * FROM assistant_token_create(
            ${input.name}, ${hash}, ${prefix}, ${input.expiresInDays}, ${input.deploymentIds}::uuid[], ${input.allowLogs}
          )
        `);
      } catch (error) {
        throw translateDatabaseError(error);
      }
      return {
        token,
        record: {
          id: row.out_id,
          name: input.name,
          prefix,
          createdAt: iso(row.out_created_at),
          expiresAt: iso(row.out_expires_at),
          lastUsedAt: null,
          revokedAt: null,
          allowLogs: input.allowLogs,
          deploymentIds: input.deploymentIds,
        },
      };
    },

    async list(userId) {
      const rows = await withUser(userId, (tx) => tx`
        SELECT t.id, t.name, t.token_prefix, t.created_at, t.expires_at, t.last_used_at, t.revoked_at, t.allow_logs,
               COALESCE(ARRAY(SELECT d.deployment_id FROM assistant_token_deployments d
                              WHERE d.token_id = t.id), ARRAY[]::uuid[]) AS deployment_ids
        FROM assistant_tokens t
        WHERE t.user_id = ${userId} AND NOT t.internal AND t.scope = 'user'
        ORDER BY t.created_at DESC
        LIMIT 100
      `);
      return rows.map(toListItem);
    },

    /**
     * Veyra "ask" için dahili jeton (migration 151): kullanıcının o anki dağıtımlarına bağlı, salt okunur,
     * günlüksüz ve kısa ömürlü. Listede ve 5 jeton sınırında görünmez. Düz metin yalnız çağırana döner.
     */
    async createInternal(userId, ttlMinutes) {
      const { token, hash, prefix } = generateToken();
      let row;
      try {
        [row] = await withUser(userId, (tx) => tx`
          SELECT * FROM assistant_token_create_internal(${hash}, ${prefix}, ${ttlMinutes})
        `);
      } catch (error) {
        throw translateDatabaseError(error);
      }
      return { token, expiresAt: iso(row.out_expires_at) };
    },

    /**
     * Platform (yönetici) jetonu: tüm projeleri SALT OKUR, günlük yetkisi yoktur (migration 197).
     * Yalnız etkin bir yönetici oluşturabilir; düz metin yalnız çağırana döner.
     */
    async createPlatform(adminId, { name, expiresInDays }) {
      const { token, hash, prefix } = generateToken();
      let row;
      try {
        [row] = await withUser(adminId, (tx) => tx`
          SELECT * FROM assistant_token_create_platform(${name}, ${hash}, ${prefix}, ${expiresInDays})
        `);
      } catch (error) {
        throw translateDatabaseError(error);
      }
      return {
        token,
        record: {
          id: row.out_id, name, prefix, scope: "platform", createdAt: iso(row.out_created_at),
          expiresAt: iso(row.out_expires_at), lastUsedAt: null, revokedAt: null, allowLogs: false, deploymentIds: [],
        },
      };
    },

    /** Yöneticinin platform jetonları (düz metin/özet yok): yalnız önek ve üst veri. */
    async listPlatform(adminId) {
      const rows = await withUser(adminId, (tx) => tx`
        SELECT t.id, t.name, t.token_prefix, t.created_at, t.expires_at, t.last_used_at, t.revoked_at, t.allow_logs
        FROM assistant_tokens t
        WHERE t.user_id = ${adminId} AND t.scope = 'platform'
        ORDER BY t.created_at DESC LIMIT 20
      `);
      return rows.map((row) => ({ ...toListItem({ ...row, deployment_ids: [] }), scope: "platform" }));
    },

    /** Süresi dolmuş dahili jetonları siler; silinen satır sayısını döndürür. */
    async purgeInternal() {
      const [row] = await sql`SELECT assistant_token_purge_internal() AS purged`;
      return Number(row?.purged ?? 0);
    },

    async revoke(userId, tokenId) {
      const [row] = await withUser(userId, (tx) => tx`SELECT assistant_token_revoke(${tokenId}) AS revoked`);
      return row?.revoked === true;
    },

    async authenticate(hash) {
      const [row] = await sql`SELECT * FROM assistant_token_authenticate(${hash})`;
      return row ?? null;
    },

    async touch(tokenId) {
      await sql`SELECT assistant_token_touch(${tokenId})`;
    },
  };
}

/** `last_used_at` yazmasını süreç içinde de seyreltir; veritabanı ayrıca dakikada bire kısıtlar. */
function makeTouchScheduler({ store, now, logger }) {
  const lastTouch = new Map();
  return (principal) => {
    const at = now();
    const last = lastTouch.get(principal.tokenId) ?? principal.lastUsedAt ?? 0;
    if (at - last < TOUCH_INTERVAL_MS) return;
    if (lastTouch.size >= TOUCH_CACHE_LIMIT) lastTouch.clear();
    lastTouch.set(principal.tokenId, at);
    void Promise.resolve(store.touch(principal.tokenId)).catch((error) => {
      logger.error(`[assistant] son kullanım zamanı yazılamadı: ${error.message}`);
    });
  };
}

function reject(res, code) {
  const status = STATUS_BY_CODE[code] ?? 401;
  return res.status(status).json({ status: "Unauthorized", code });
}

/**
 * Asistan jetonu ara katmanı. Yalnız `Authorization: Bearer dvra_...` kabul
 * edilir; oturum JWT'si biçimden dolayı veritabanına bile gitmeden reddedilir.
 * Başarılıysa `req.assistant` kurulur — `req.user` ASLA kurulmaz, böylece
 * oturum kullanıcısı varsayan hiçbir kod yolu bu isteği tanımaz.
 */
export function makeRequireAssistantToken({ store, now = Date.now, logger = console }) {
  const scheduleTouch = makeTouchScheduler({ store, now, logger });
  return async function requireAssistantToken(req, res, next) {
    const value = bearerValue(req.headers.authorization);
    if (!value) return reject(res, "ASSISTANT_TOKEN_REQUIRED");
    if (!isAssistantTokenShape(value)) return reject(res, "ASSISTANT_TOKEN_INVALID");

    let verdict;
    try {
      verdict = evaluateTokenRecord(await store.authenticate(hashToken(value)), now());
    } catch (error) {
      logger.error(`[assistant] jeton doğrulaması başarısız: ${error.message}`);
      return res.status(503).json({ status: "Authentication temporarily unavailable", code: "ASSISTANT_UNAVAILABLE" });
    }
    if (!verdict.ok) return reject(res, verdict.code);

    req.assistant = verdict.principal;
    scheduleTouch(verdict.principal);
    return next();
  };
}
