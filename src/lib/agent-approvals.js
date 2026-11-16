import crypto from "crypto";
import { safeRepoUrl } from "./agent-project-tools.js";

/**
 * Riskli işlem onayı (adım-yukarı): PAT ve OAuth erişim jetonları için.
 * Oturum/JWT istekleri etkilenmez. Saf parçalar; DB ve Redis yok.
 */

export const APPROVAL_TTL_MINUTES = 10;
export const APPROVAL_MAX_PENDING_PER_USER = 20;
export const APPROVAL_HEADER = "x-deployvera-approval";

const ALWAYS = new Map([
  ["POST /deployments/:id/builds/:buildId/rollback", "rollback"],
  ["DELETE /deployments/:id/envs/:envUuid", "delete_env"],
  // Proje oluşturma kota/kaynak tüketir; alan adı değişikliği canlı yönlendirmeyi değiştirir.
  ["POST /services/:id/deployments", "create_project"],
  ["PATCH /deployments/:id/domain", "set_domain"],
  ["DELETE /deployments/:id/domain", "remove_domain"],
]);
const DEPLOY = new Map([
  ["POST /deployments/:id/deploy", "deploy"],
  ["POST /deployments/:id/repository-commits/:sha/deploy", "deploy_commit"],
]);

export const generateApprovalId = () => `apr_${crypto.randomBytes(18).toString("base64url")}`;
export const isApprovalId = (v) => typeof v === "string" && /^apr_[A-Za-z0-9_-]{20,40}$/.test(v);

  const key = `${String(method).toUpperCase()} ${pattern}`;
  if (ALWAYS.has(key)) return ALWAYS.get(key);
  if (requireDeployApproval && DEPLOY.has(key)) return DEPLOY.get(key);
  return null;
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
}

/** İstek parmak izi: yöntem + rota deseni + yol parametreleri + gövde özeti. */
export function approvalFingerprint({ method, pattern, params, body }) {
  const cleanParams = {};
  for (const [k, v] of Object.entries(params || {})) cleanParams[k] = String(v);
  return {
    method: String(method).toUpperCase(),
    route: pattern,
    params: cleanParams,
    bodyHash: crypto.createHash("sha256").update(canonicalJson(body ?? {})).digest("hex"),
  };
}

const short = (v) => String(v).slice(0, 8);

/** Silinecek ortam değişkeninin adını bulur (yalnız anahtar adı); hata olursa null. */
export async function resolveEnvKey(userId, deploymentId, envUuid, listEnvFn) {
  try {
    const fn = listEnvFn || (await import("./deployments.js")).listEnv;
    const envs = await fn(userId, deploymentId);
    const hit = Array.isArray(envs) ? envs.find((e) => e?.uuid === envUuid) : null;
    return typeof hit?.key === "string" ? hit.key : null;
  } catch {
    return null;
  }
}

const ENV_KEY_SAFE = /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/;

const BRANCH_SAFE = /^[a-z0-9][a-z0-9._/-]{0,99}$/i;
const DOMAIN_SAFE = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/i;

/**
 * Ortam değişkeni adı (değer ASLA değil). Çözülemezse kısa uuid'ye döner.
 * create_project: projectName = hizmet adı; extra.repoUrl/branch/appName. set_domain/remove_domain: extra.domain.
 */
export function describeAction(kind, params, projectName, extra = {}) {
  const envName = ENV_KEY_SAFE.test(String(extra.envKey ?? "")) ? extra.envKey : "";
  const repo = safeRepoUrl(extra.repoUrl);
  const branch = BRANCH_SAFE.test(String(extra.branch ?? "")) ? extra.branch : "";
  const domain = DOMAIN_SAFE.test(String(extra.domain ?? "")) ? String(extra.domain).toLowerCase() : "";
  if (kind === "create_project") {
    const appName = typeof extra.appName === "string" && extra.appName && extra.appName.length <= 80 && !/[\u0000-\u001f\u007f]/.test(extra.appName) ? extra.appName : "";
    return {
      kind, projectName: projectName || "",
      detail: `"${projectName || "Hizmet"}" hizmetinde ${repo || "belirtilen depo"} deposundan${branch ? ` (dal: ${branch})` : ""}${appName ? ` "${appName}" adlı` : ""} yeni bir proje oluşturulacak`,
      ...(repo ? { repoUrl: repo } : {}), ...(branch ? { branch } : {}),
    };
  }
  if (kind === "set_domain") {
    return { kind, projectName: projectName || "", detail: `${domain || "Özel alan adı"} alan adı projeye bağlanacak (canlı yönlendirme değişir)`, ...(domain ? { domain } : {}) };
  }
  if (kind === "remove_domain") {
    return { kind, projectName: projectName || "", detail: `${domain || "Özel"} alan adı projeden kaldırılacak (adres yönetilen adrese döner)`, ...(domain ? { domain } : {}) };
  }
  const detail = {
    delete_env: `${envName || short(params.envUuid)} ortam değişkeni silinecek`,
    deploy: "Yeni bir dağıtım başlatılacak",
    deploy_commit: `Commit ${String(params.sha || "").slice(0, 7)} dağıtılacak`,
  }[kind] || "İşlem yapılacak";
  return { kind, projectName: projectName || "", detail };
}

/** Bekleyen bir onay süresi dolmuşsa etkin durum "expired". */
export function effectiveStatus(row, now = Date.now()) {
  if (row.status === "pending" && new Date(row.expires_at).getTime() <= now) return "expired";
  if (row.status === "approved" && new Date(row.expires_at).getTime() <= now) return "expired";
  return row.status;
}

export function publicApproval(row) {
  return {
    id: row.id,
    status: effectiveStatus(row),
    action: row.action,
    tokenKind: row.token_kind,
    tokenLabel: row.token_label,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    decidedAt: row.decided_at ?? null,
  };
}

const sameParams = (a, b) => canonicalJson(a) === canonicalJson(b);

/**
 * Yeniden deneme doğrulaması (saf). -> { ok: true } | { ok:false, code }
 * row: DB satırı; ctx: { userId, tokenId, fingerprint }.
 */
export function verifyApproval(row, ctx, now = Date.now()) {
  if (!row || row.user_id !== ctx.userId || row.token_id !== ctx.tokenId) return { ok: false, code: "APPROVAL_INVALID" };
  const fp = ctx.fingerprint;
  if (row.method !== fp.method || row.route !== fp.route || row.body_hash !== fp.bodyHash || !sameParams(row.params, fp.params)) {
    return { ok: false, code: "APPROVAL_INVALID" };
  }
  if (row.status === "used") return { ok: false, code: "APPROVAL_INVALID" };
  if (row.status === "denied") return { ok: false, code: "APPROVAL_DENIED" };
  if (new Date(row.expires_at).getTime() <= now) return { ok: false, code: "APPROVAL_EXPIRED" };
  if (row.status === "pending") return { ok: false, code: "APPROVAL_PENDING" };
  return row.status === "approved" ? { ok: true } : { ok: false, code: "APPROVAL_INVALID" };
}
