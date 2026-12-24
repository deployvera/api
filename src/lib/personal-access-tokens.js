import crypto from "crypto";

/**
 * Kişisel erişim anahtarı (PAT) — ajan erişimi (Claude Code, Cursor, MCP).
 *
 * Biçim: `dvp_` + 43 karakter base64url (32 rastgele bayt). Yalnız oluşturulurken
 * bir kez gösterilir; veritabanında sha256 özeti tutulur. Projeleri yönetmek,
 * destek bildirimi göndermek, kendi hizmetinde proje oluşturmak (her zaman tarayıcı onayıyla) ve özel alan adı
 * bağlamak/kaldırmak (her zaman onayla) için kullanılır. Hizmet satın alma/oluşturma, faturalama,
 * yasal onay, hesap ve yönetim uçları ASLA izin listesinde değildir.
 */

export const PAT_PREFIX = "dvp_";
export const PAT_TOKEN_LENGTH = PAT_PREFIX.length + 43;
export const PAT_DISPLAY_PREFIX_LENGTH = 12;
export const PAT_SCOPES = ["read", "deploy", "env", "support"];
/** Panelin oluşturma formunda sunduğu kapsamlar. `support` yalnız OAuth (MCP) bağlantısında verilir. */
export const PAT_CREATE_SCOPES = ["read", "deploy", "env"];
export const PAT_EXPIRY_DAYS = [30, 90, 365];
export const PAT_DEFAULT_EXPIRY_DAYS = 90;
export const PAT_MAX_ACTIVE_PER_USER = 10;
export const PAT_NAME_MAX = 60;
export const PAT_RATE_LIMIT_PER_MINUTE = 120;
export const PAT_LAST_USED_THROTTLE_SECONDS = 300;

export function agentTokensEnabled(env = process.env) {
  return String(env.AGENT_TOKENS_ENABLED || "").trim().toLowerCase() === "true";
}

/** Başlıktaki Bearer değeri PAT biçimi mi (yalnız ön ek; geçerlilik ayrıca denetlenir). */
export function isPatCandidate(token) {
  return typeof token === "string" && token.startsWith(PAT_PREFIX);
}

/** Tam biçim denetimi: dvp_ + 43 base64url karakter. */
export function parsePatToken(token) {
  if (typeof token !== "string") return null;
  if (token.length !== PAT_TOKEN_LENGTH) return null;
  if (!/^dvp_[A-Za-z0-9_-]{43}$/.test(token)) return null;
  return token;
}

export function generatePatToken() {
  return `${PAT_PREFIX}${crypto.randomBytes(32).toString("base64url")}`;
}

export function hashPatToken(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

/** Günlükte ve listede gösterilen ilk 12 karakter. */
export function patDisplayPrefix(token) {
  return String(token).slice(0, PAT_DISPLAY_PREFIX_LENGTH);
}

/**
 * İzin listesi: `METODU /api'siz-rota-deseni` -> gereken kapsam.
 * Anahtarlar Express rota desenidir (req.baseUrl + req.route.path).
 */
const ALLOWLIST = new Map([
  ["GET /services", "read"],
  ["GET /services/:id", "read"],
  ["GET /deployments", "read"],
  ["GET /deployments/status", "read"],
  ["GET /deployments/capabilities", "read"],
  ["GET /deployments/:id", "read"],
  ["GET /deployments/:id/builds", "read"],
  ["GET /deployments/:id/builds/:buildId", "read"],
  ["GET /deployments/:id/logs", "read"],
  ["GET /deployments/:id/runtime-diagnosis", "read"],
  ["GET /deployments/:id/commit-status", "read"],
  ["GET /deployments/:id/repository-commits", "read"],
  ["GET /deployments/:id/rollback-options", "read"],
  // Yönetilen veritabanı görünürlüğü (salt okunur): bağlantı/oturum/parola rotaları ASLA listeye eklenmez.
  ["GET /services/:id/managed-databases", "read"],
  ["GET /managed-databases/:id/logs", "read"],
  // Depo listeleri (yanıt yalnız ad/adres/dal/gizlilik; belirteç ve kurulum kimlikleri süzülür).
  ["GET /github/repositories", "read"],
  ["GET /gitlab/repositories", "read"],
  ["GET /gitea/repositories", "read"],
  // Salt okunur canlı DNS yoklaması (bağlı alan adının her adı yönetilen adrese yönleniyor mu).
  ["POST /domains/connections/:deploymentId/check", "read"],
  // Proje oluşturma ve alan adı: onay zorunludur (agent-approvals.js); hizmet satın alma burada YOK.
  ["POST /services/:id/deployments", "deploy"],
  ["POST /deployments/:id/domain/verification", "deploy"],
  ["PATCH /deployments/:id/domain", "deploy"],
  ["DELETE /deployments/:id/domain", "deploy"],
  ["POST /deployments/:id/deploy", "deploy"],
  ["POST /deployments/:id/repository-commits/:sha/deploy", "deploy"],
  ["POST /deployments/:id/builds/:buildId/cancel", "deploy"],
  ["POST /deployments/:id/builds/:buildId/rollback", "deploy"],
  ["GET /deployments/:id/envs", "env"],
  ["POST /deployments/:id/envs", "env"],
  ["POST /deployments/:id/envs/bulk", "env"],
  ["POST /deployments/:id/envs/apply", "env"],
  ["DELETE /deployments/:id/envs/:envUuid", "env"],
  // Onay durumunu yoklama: yalnız onayı isteyen jeton (rota içinde jeton kimliği denetlenir).
  ["GET /approvals/:id/status", "read"],
  // AI-generated issue reports and product suggestions create an owner-scoped support ticket.
  ["POST /tickets", "support"], // eski MCP sürümleri; yeni sürüm /mcp-feedback kullanır
  ["POST /mcp-feedback", "support"],
]);

/** `/api/deployments/:id` -> `/deployments/:id` (sondaki eğik çizgi atılır). */
export function normalizeRoutePattern(baseUrl, routePath) {
  if (typeof routePath !== "string") return null;
  let full = `${baseUrl || ""}${routePath}`.replace(/^\/api(?=\/|$)/, "");
  if (full.length > 1) full = full.replace(/\/+$/, "");
  return full || "/";
}

/** İzin listesindeki rota için gereken kapsamı döndürür; listede yoksa null. */
export function requiredScopeFor(method, pattern) {
  if (typeof method !== "string" || typeof pattern !== "string") return null;
  return ALLOWLIST.get(`${method.toUpperCase()} ${pattern}`) ?? null;
}

/**
 * PAT isteği kararı.
 * -> { ok: true } | { ok: false, status: 403, code, scope? }
 */
export function checkPatAccess({ method, baseUrl, routePath, scopes }) {
  const pattern = normalizeRoutePattern(baseUrl, routePath);
  const scope = pattern ? requiredScopeFor(method, pattern) : null;
  if (!scope) return { ok: false, status: 403, code: "PAT_ROUTE_NOT_ALLOWED" };
  if (!Array.isArray(scopes) || !scopes.includes(scope)) {
    return { ok: false, status: 403, code: "PAT_SCOPE_MISSING", scope };
  }
  return { ok: true, scope };
}

const ALLOWLIST_MATCHERS = [...ALLOWLIST].map(([key, scope]) => {
  const [method, pattern] = key.split(" ");
  return { method, scope, regex: new RegExp(`^${pattern.replace(/:[A-Za-z]+/g, "[^/]+")}$`) };
});

/**
 * Rota henüz eşleşmeden (router.use katmanındaki ön kimlik doğrulama) kullanılan
 * ÖN SÜZGEÇ: somut yolu izin listesi desenlerine karşı dener. Gerçek karar her
 * zaman rota seviyesindeki `checkPatAccess` ile (rota deseniyle) yeniden verilir.
 */
export function checkPatPathPrefilter({ method, path, scopes }) {
  const clean = String(path || "").split("?", 1)[0].replace(/^\/api(?=\/|$)/, "").replace(/\/+$/, "") || "/";
  const matches = ALLOWLIST_MATCHERS.filter((m) => m.method === String(method).toUpperCase() && m.regex.test(clean));
  if (matches.length === 0) return { ok: false, status: 403, code: "PAT_ROUTE_NOT_ALLOWED" };
  const granted = Array.isArray(scopes) ? matches.find((m) => scopes.includes(m.scope)) : null;
  if (!granted) return { ok: false, status: 403, code: "PAT_SCOPE_MISSING", scope: matches[0].scope };
  return { ok: true, scope: granted.scope };
}

/** Oluşturma girdisi doğrulaması. -> { ok, name, scopes, expiresInDays } | { ok:false, code } */
export function validateCreateInput(body) {
  const input = body && typeof body === "object" ? body : {};
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (name.length < 1 || name.length > PAT_NAME_MAX || /[\u0000-\u001f\u007f]/.test(name)) {
    return { ok: false, code: "INVALID_NAME" };
  }
  const requested = input.scopes;
  if (
    !Array.isArray(requested)
    || requested.length === 0
    || requested.some((s) => typeof s !== "string" || !PAT_CREATE_SCOPES.includes(s))
    || !requested.includes("read")
  ) {
    return { ok: false, code: "INVALID_SCOPES" };
  }
  const scopes = PAT_SCOPES.filter((s) => requested.includes(s));
  const days = input.expiresInDays === undefined ? PAT_DEFAULT_EXPIRY_DAYS : input.expiresInDays;
  if (!PAT_EXPIRY_DAYS.includes(days)) return { ok: false, code: "INVALID_EXPIRY" };
  if (input.requireDeployApproval !== undefined && typeof input.requireDeployApproval !== "boolean") {
    return { ok: false, code: "INVALID_REQUIRE_DEPLOY_APPROVAL" };
  }
  return { ok: true, name, scopes, expiresInDays: days, requireDeployApproval: input.requireDeployApproval === true };
}

export function publicAccessToken(row) {
  return {
    id: row.id,
    name: row.name,
    tokenPrefix: row.token_prefix,
    scopes: row.scopes,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    lastUsedAt: row.last_used_at ?? null,
    requireDeployApproval: row.require_deploy_approval === true,
  };
}

/** PAT yanıtlarında ortam değişkeni değerleri asla dönmez (env kapsamı yazma-only). */
export function stripEnvValues(envs) {
  if (!Array.isArray(envs)) return envs;
  return envs.map(({ value, ...rest }) => ({
    ...rest,
    has_value: rest.value_hidden === true || (value !== undefined && value !== null && value !== ""),
  }));
}

const PAT_DATABASE_FIELDS = [
  "id", "service_id", "name", "engine", "database_name", "status", "created_at", "updated_at",
  "service_label", "service_status",
];

/**
 * PAT yanıtlarında yönetilen veritabanı satırları izin listesiyle süzülür:
 * iç uç nokta (internal_endpoint), kullanıcı, parola, bağlantı dizesi gibi alanlar
 * (bugün veya ileride eklense de) jetona asla ulaşmaz.
 */
export function stripDatabaseSecrets(databases) {
  if (!Array.isArray(databases)) return databases;
  return databases.map((row) => Object.fromEntries(
    PAT_DATABASE_FIELDS.filter((key) => row?.[key] !== undefined).map((key) => [key, row[key]]),
  ));
}
