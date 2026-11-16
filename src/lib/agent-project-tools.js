import { CustomDomainError, normalizeCustomDomain } from "./custom-domains.js";

/**
 * Ajan (PAT/OAuth jetonu) için proje oluşturma ve alan adı araçlarının saf yardımcıları.
 * DB/Redis yok; rota katmanı (agent-project-routes.js) bunları çağırır.
 */

const CONTROL = /[\u0000-\u001f\u007f]/;
const BRANCH = /^[a-z0-9][a-z0-9._/-]*$/i;

export const TOKEN_CREATE_SOURCES = ["public", "github", "gitlab", "gitea"];
export const TOKEN_CREATE_BUILD_PACKS = ["nixpacks", "railpack", "dockerfile", "static"];
/**
 * Jetonla proje oluştururken kabul edilen gövde alanları. Ortam değişkeni (envVars), şifre koruması,
 * erişim modu, Compose, hesap alt alanı ve otomatik dağıtım ASLA kabul edilmez: onay sayfası yalnız
 * hizmet/depo/dalı gösterir, gizli alanlar onaylanan işleme sızamaz.
 */
export const TOKEN_CREATE_FIELDS = ["repoUrl", "source", "branch", "name", "buildPack", "port", "baseDirectory", "dockerfileLocation"];

const bad = (code, field) => ({ ok: false, code, field });

/** Onay sayfasında gösterilecek güvenli depo adresi (https, kimlik bilgisi/sorgu yok). null: geçersiz. */
export function safeRepoUrl(value) {
  if (typeof value !== "string" || value.length > 300 || CONTROL.test(value)) return null;
  let url;
  try { url = new URL(value.trim()); } catch { return null; }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || !url.hostname.includes(".")) return null;
  return `${url.origin}${url.pathname}`.replace(/\/+$/, "");
}

const textField = (value, max) => typeof value === "string" && value.length >= 1 && value.length <= max && !CONTROL.test(value);

/** -> { ok: true, body } | { ok: false, code, field } */
export function validateTokenCreateBody(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return bad("INVALID_REQUEST_FIELD", "body");
  for (const key of Object.keys(body)) {
    if (!TOKEN_CREATE_FIELDS.includes(key)) return bad("PAT_FIELD_NOT_ALLOWED", key);
  }
  if (!safeRepoUrl(body.repoUrl)) return bad("REPO_URL_INVALID", "repoUrl");
  if (body.source !== undefined && !TOKEN_CREATE_SOURCES.includes(body.source)) return bad("SOURCE_PROVIDER_INVALID", "source");
  if (body.branch !== undefined && !(typeof body.branch === "string" && body.branch.length <= 100 && BRANCH.test(body.branch))) return bad("BRANCH_INVALID", "branch");
  if (body.name !== undefined && !(textField(body.name, 80))) return bad("DEPLOYMENT_NAME_INVALID", "name");
  if (body.buildPack !== undefined && !TOKEN_CREATE_BUILD_PACKS.includes(body.buildPack)) return bad("BUILD_SETTINGS_UNSUPPORTED", "buildPack");
  if (body.port !== undefined && !(Number.isInteger(body.port) && body.port >= 1 && body.port <= 65535)) return bad("PORT_INVALID", "port");
  for (const key of ["baseDirectory", "dockerfileLocation"]) {
    if (body[key] !== undefined && !textField(body[key], 200)) return bad("INVALID_REQUEST_FIELD", key);
  }
  return { ok: true, body };
}

/** -> { ok: true, domain, includeWww } | { ok: false, code, field }. Yalnız `domain` ve `includeWww`. */
export function validateTokenDomainBody(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return bad("INVALID_REQUEST_FIELD", "body");
  for (const key of Object.keys(body)) {
    if (key !== "domain" && key !== "includeWww") return bad("PAT_FIELD_NOT_ALLOWED", key);
  }
  if (body.includeWww !== undefined && typeof body.includeWww !== "boolean") return bad("CUSTOM_DOMAIN_INVALID", "includeWww");
  let domain;
  try { domain = normalizeCustomDomain(body.domain); } catch (error) {
    if (error instanceof CustomDomainError) return bad(error.code, "domain");
    throw error;
  }
  return { ok: true, domain, includeWww: body.includeWww };
}

const SERVICE_FIELDS = [
  "id", "label", "status", "plan_name", "plan_category", "plan_kind", "app_quota", "cpu_limit", "memory_mb", "disk_gb",
  "is_trial", "payment_overdue", "billing_cycle", "period_ends_at", "created_at",
];

/** Jeton yanıtında hizmet satırı izin listesiyle süzülür (fatura/sağlayıcı/iç alanlar dışarı çıkmaz). */
export function publicServiceRow(row) {
  const out = {};
  for (const key of SERVICE_FIELDS) if (row?.[key] !== undefined) out[key] = row[key];
  out.deployment_count = Number(row?.deployment_count ?? 0) || 0;
  return out;
}

/** Depo listesi: yalnız ad, adres, varsayılan dal ve gizlilik. Kimlik/kurulum/ssh/izin alanları düşer. */
export function publicRepositories(list) {
  if (!Array.isArray(list)) return [];
  return list.map((repo) => ({
    fullName: String(repo?.fullName ?? ""),
    htmlUrl: String(repo?.htmlUrl ?? ""),
    defaultBranch: String(repo?.defaultBranch ?? "main"),
    private: repo?.private === true,
  })).filter((repo) => repo.fullName && repo.htmlUrl);
}
