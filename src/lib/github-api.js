// GitHub REST yardımcıları: Redis/veritabanı bağımlılığı yoktur, bu yüzden sahte
// fetch ile doğrudan test edilebilir. İstemci tarafı sınıflandırma ve günlük
// kuralları burada tek yerde durur.
import crypto from "node:crypto";
import {
  createBudget, createConcurrencyLimiter, readBudgetConfig, isBackground, runInBackground,
} from "./github-budget.js";

export { runInBackground };

const API_VERSION = "2022-11-28";
const DEFAULT_RATE_LIMIT_RETRY_SECONDS = 60; // ikincil sınırlarda başlık yoksa
const MAX_RETRY_SECONDS = 3700;
const ETAG_MAX_ENTRIES = 300;
const ETAG_MAX_PAYLOAD_CHARS = 256_000;
const PUBLIC_CACHE_MAX_ENTRIES = 500;
const COOLDOWN_MAX_ENTRIES = 2000;
const LOG_WINDOW_MS = 60_000;
const LOG_MAX_ENTRIES = 200;
const LOG_MESSAGE_MAX = 200;
const RATE_LIMIT_MESSAGE = /rate limit|abuse/i;
const KNOWN_REPO_SEGMENTS = new Set(["commits", "branches", "contents"]);
const KNOWN_PATH_WORDS = new Set(["user", "installations", "repositories", "applications", "login", "oauth", "access_token"]);

export class GitHubError extends Error {
  /** details: { retryAfterSeconds, reason } yalnız GITHUB_RATE_LIMITED için doludur. */
  constructor(code, message = code, status = null, details = {}) {
    super(message);
    this.code = code;
    this.status = status;
    this.retryAfterSeconds = details?.retryAfterSeconds ?? null;
    this.reason = details?.reason ?? null;
  }
}

/** GitHub hız sınırı başlıklarından bekleme süresini (saniye) çıkarır. */
export function retryAfterSecondsFrom(headers, nowMs = Date.now()) {
  const retry = headers?.get?.("retry-after");
  if (retry != null && retry !== "") {
    const seconds = Number(retry);
    if (Number.isFinite(seconds)) return Math.min(MAX_RETRY_SECONDS, Math.max(1, Math.ceil(seconds)));
    const date = Date.parse(retry);
    if (Number.isFinite(date)) return Math.min(MAX_RETRY_SECONDS, Math.max(1, Math.ceil((date - nowMs) / 1000)));
  }
  const reset = Number(headers?.get?.("x-ratelimit-reset"));
  if (headers?.get?.("x-ratelimit-remaining") === "0" && Number.isFinite(reset) && reset > 0) {
    return Math.min(MAX_RETRY_SECONDS, Math.max(1, Math.ceil(reset - nowMs / 1000)));
  }
  return DEFAULT_RATE_LIMIT_RETRY_SECONDS;
}

/** Çalışma zamanı durumu: bütçe, eşzamanlılık, soğuma, ETag ve herkese açık önbellek. */
const runtime = {
  budget: createBudget(),
  limiter: createConcurrencyLimiter({ max: readBudgetConfig().userMaxConcurrent }),
  cooldowns: new Map(), // kapsam -> bitiş zamanı (ms)
  etags: new Map(), // `${kapsam}|${yol}` -> { etag, payload }
  publicCache: new Map(), // anahtar -> { value, expires, pending }
};

/** Redis ve/veya ayarları bağlar; testlerde tüm durumu da sıfırlar. */
export function configureGitHubRuntime({ redis, config, now } = {}) {
  const effective = { ...readBudgetConfig(), ...(config ?? {}) };
  runtime.budget = createBudget({ config: effective, redis: redis ?? null, ...(now ? { now } : {}) });
  runtime.limiter = createConcurrencyLimiter({ max: effective.userMaxConcurrent });
  runtime.cooldowns.clear();
  runtime.etags.clear();
  runtime.publicCache.clear();
  return runtime.budget.config;
}
export const githubRuntimeConfig = () => runtime.budget.config;

/** Bir kapsamın (kullanıcının) ETag ve soğuma kayıtlarını siler (bağlantı kesilince/yenilenince). */
export function forgetGitHubScope(scope) {
  runtime.cooldowns.delete(scope);
  const prefix = `${scope}|`;
  for (const key of runtime.etags.keys()) if (key.startsWith(prefix)) runtime.etags.delete(key);
}

/** HTTP yanıtını müşteriye/panele anlamlı bir hata koduna çevirir. */
export function classifyGitHubFailure({ status, headers, message, authenticated, notFoundCode = "GITHUB_UNAVAILABLE" }) {
  if (status === 404) return notFoundCode;
  if (status === 401 && authenticated) return "GITHUB_RECONNECT_REQUIRED";
  if (status === 429) return "GITHUB_RATE_LIMITED";
  if (status === 403) {
    const exhausted = headers?.get?.("x-ratelimit-remaining") === "0";
    const retry = headers?.get?.("retry-after") != null;
    if (exhausted || retry || RATE_LIMIT_MESSAGE.test(String(message || ""))) return "GITHUB_RATE_LIMITED";
  }
  return "GITHUB_UNAVAILABLE";
}

/** Kimlik, depo adı ve sorgu içermeyen yol şablonu: /repos/:owner/:repo/commits */
export function githubPathTemplate(path) {
  const segments = String(path || "").split("?")[0].split("/").filter(Boolean);
  const isRepo = segments[0] === "repos";
  const mapped = segments.map((segment, index) => {
    if (isRepo) {
      if (index === 0) return segment;
      if (index === 1) return ":owner";
      if (index === 2) return ":repo";
      if (index === 3) return KNOWN_REPO_SEGMENTS.has(segment) ? segment : ":x";
      return ":ref";
    }
    if (KNOWN_PATH_WORDS.has(segment)) return segment;
    return /^\d+$/.test(segment) ? ":id" : ":x";
  });
  return `/${mapped.join("/")}`;
}

/** Aynı satırı pencere içinde yalnız bir kez geçirir; bellek sınırlıdır. */
export function createLogLimiter({ now = Date.now, windowMs = LOG_WINDOW_MS, max = LOG_MAX_ENTRIES } = {}) {
  const seen = new Map();
  return (line) => {
    const current = now();
    const last = seen.get(line);
    if (last !== undefined && current - last < windowMs) return false;
    if (seen.size >= max) {
      for (const [key, at] of seen) if (current - at >= windowMs) seen.delete(key);
      if (seen.size >= max) seen.delete(seen.keys().next().value);
    }
    seen.set(line, current);
    return true;
  };
}

// Sayı içeren sözcükler (kullanıcı/IP/depo kimliği) ve tırnaklı adlar günlüğe girmez.
function safeMessage(message) {
  return String(message || "")
    .replace(/(["'`])[^"'`]*\1/g, "$1…$1")
    .replace(/\b[\w.-]*\d[\w.-]*\b/g, "#")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, LOG_MESSAGE_MAX);
}

const shouldLog = createLogLimiter();

function logFailure({ status, path, code, message }) {
  const line = `[github] status=${status} path=${githubPathTemplate(path)} code=${code} msg=${safeMessage(message)}`;
  if (shouldLog(line)) console.warn(line);
}

/** Ağ/zaman aşımı hatası: yalnız hata sınıfı ve sistem kodu günlüğe yazılır. */
export function networkFailure(path, error) {
  const detail = [error?.name, error?.cause?.code, error?.code].filter(Boolean).join(" ");
  logFailure({ status: "network", path, code: "GITHUB_UNAVAILABLE", message: detail || "network error" });
  return new GitHubError("GITHUB_UNAVAILABLE", error?.message || "network error", null);
}

/** Başarısız bir GitHub yanıtından GitHubError üretir ve tek satır günlük yazar. */
export function httpFailure({ path, response, payload, authenticated, notFoundCode }) {
  const message = payload?.message || `GitHub HTTP ${response.status}`;
  const code = classifyGitHubFailure({
    status: response.status, headers: response.headers, message, authenticated, notFoundCode,
  });
  logFailure({ status: response.status, path, code, message });
  if (code === "GITHUB_RATE_LIMITED") {
    return new GitHubError(code, message, response.status, {
      retryAfterSeconds: retryAfterSecondsFrom(response.headers), reason: "github",
    });
  }
  return new GitHubError(code, message, response.status);
}

const tokenScope = (token) => (token ? `tok:${crypto.createHash("sha256").update(token).digest("hex").slice(0, 16)}` : "anon");

function rateLimited(path, { retryAfterSeconds, reason, scope }) {
  logFailure({
    status: reason === "own_budget" ? "budget" : "cooldown", path, code: "GITHUB_RATE_LIMITED",
    message: `${reason} ${scope === "anon" ? "anonymous" : "authenticated"}`,
  });
  return new GitHubError("GITHUB_RATE_LIMITED", reason === "own_budget" ? "GitHub request budget exceeded" : "GitHub rate limit cooldown", 429, {
    retryAfterSeconds: Math.max(1, Math.ceil(retryAfterSeconds)), reason,
  });
}

function startCooldown(scope, seconds) {
  if (runtime.cooldowns.size >= COOLDOWN_MAX_ENTRIES) {
    const current = Date.now();
    for (const [key, until] of runtime.cooldowns) if (until <= current) runtime.cooldowns.delete(key);
    if (runtime.cooldowns.size >= COOLDOWN_MAX_ENTRIES) runtime.cooldowns.delete(runtime.cooldowns.keys().next().value);
  }
  runtime.cooldowns.set(scope, Date.now() + seconds * 1000);
}

function rememberEtag(key, etag, text, payload) {
  if (!etag || text.length > ETAG_MAX_PAYLOAD_CHARS) return;
  runtime.etags.delete(key);
  runtime.etags.set(key, { etag, payload });
  if (runtime.etags.size > ETAG_MAX_ENTRIES) runtime.etags.delete(runtime.etags.keys().next().value);
}

export async function githubRequest(path, token, { notFoundCode = "GITHUB_UNAVAILABLE", scope = tokenScope(token) } = {}) {
  const cooldownUntil = runtime.cooldowns.get(scope) ?? 0;
  if (cooldownUntil > Date.now()) {
    throw rateLimited(path, { retryAfterSeconds: (cooldownUntil - Date.now()) / 1000, reason: "github", scope });
  }
  const background = isBackground();
  const slot = await runtime.budget.consume(scope, { background });
  if (!slot.allowed) throw rateLimited(path, { retryAfterSeconds: slot.retryAfterSeconds, reason: "own_budget", scope });
  const release = await runtime.limiter.acquire(scope);
  if (!release) {
    await slot.refund();
    throw rateLimited(path, { retryAfterSeconds: 5, reason: "own_budget", scope });
  }
  const etagKey = `${scope}|${path}`;
  const previous = runtime.etags.get(etagKey);
  try {
    let response;
    try {
      response = await fetch(`https://api.github.com${path}`, {
        headers: {
          Accept: "application/vnd.github+json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(previous ? { "If-None-Match": previous.etag } : {}),
          "X-GitHub-Api-Version": API_VERSION,
          "User-Agent": "DeployVera",
        },
        signal: AbortSignal.timeout(15_000),
      });
    } catch (error) {
      await slot.refund();
      throw networkFailure(path, error);
    }
    if (response.status === 304 && previous) {
      await slot.refund(); // koşullu istek 304 dönerse GitHub kotasından düşmez
      return structuredClone(previous.payload);
    }
    const text = await response.text().catch(() => "");
    let payload = {};
    try { payload = text ? JSON.parse(text) : {}; } catch { payload = {}; }
    if (!response.ok) {
      const failure = httpFailure({ path, response, payload, authenticated: Boolean(token), notFoundCode });
      if (failure.code === "GITHUB_RATE_LIMITED") startCooldown(scope, failure.retryAfterSeconds ?? DEFAULT_RATE_LIMIT_RETRY_SECONDS);
      throw failure;
    }
    rememberEtag(etagKey, response.headers?.get?.("etag"), text, payload);
    return payload;
  } finally {
    release();
  }
}

export const toCommit = (entry) => ({
  sha: String(entry?.sha || ""),
  shortSha: String(entry?.sha || "").slice(0, 7),
  message: String(entry?.commit?.message || "").split("\n")[0].slice(0, 200),
  authorName: entry?.commit?.author?.name ? String(entry.commit.author.name).slice(0, 120) : null,
  authoredAt: entry?.commit?.author?.date ? String(entry.commit.author.date) : null,
  url: entry?.html_url ? String(entry.html_url) : null,
});

/**
 * PUBLIC yolu yalnız gerçekten anonim okunabilen depolara açıktır. Belirteç
 * verilirse yalnız hız sınırını yükseltmek içindir (5000/saat yerine 60/saat).
 */
/** Herkese açık veri kullanıcıdan bağımsızdır; birleştirilmiş ve kısa ömürlü önbellekte durur. */
async function cachedPublic(key, load) {
  const ttlMs = runtime.budget.config.publicCacheTtlSeconds * 1000;
  const current = Date.now();
  const entry = runtime.publicCache.get(key);
  if (entry?.pending) return entry.pending;
  if (entry && entry.expires > current) return structuredClone(entry.value);
  if (runtime.publicCache.size >= PUBLIC_CACHE_MAX_ENTRIES) {
    for (const [k, v] of runtime.publicCache) if (!v.pending && v.expires <= current) runtime.publicCache.delete(k);
    if (runtime.publicCache.size >= PUBLIC_CACHE_MAX_ENTRIES) return load();
  }
  const slot = { value: null, expires: 0, pending: null };
  runtime.publicCache.set(key, slot);
  slot.pending = Promise.resolve().then(load).then((value) => {
    slot.value = value;
    slot.expires = Date.now() + ttlMs;
    slot.pending = null;
    return structuredClone(value);
  }, (error) => {
    if (runtime.publicCache.get(key) === slot) runtime.publicCache.delete(key);
    throw error;
  });
  return slot.pending;
}

export async function assertPublicRepository(repoUrl, token = null, { scope } = {}) {
  let url;
  try {
    url = new URL(String(repoUrl || ""));
  } catch {
    throw new GitHubError("GITHUB_REPO_FORBIDDEN", "Geçersiz GitHub depo adresi");
  }
  const segments = url.pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "").split("/");
  if (url.hostname.toLowerCase() !== "github.com" || segments.length !== 2) {
    throw new GitHubError("GITHUB_REPO_FORBIDDEN", "Geçersiz GitHub depo adresi");
  }
  const path = segments.map(encodeURIComponent).join("/");
  return cachedPublic(`repo|${path.toLowerCase()}`, async () => {
    const repository = await githubRequest(`/repos/${path}`, token, {
      notFoundCode: "GITHUB_REPO_FORBIDDEN", ...(scope ? { scope } : {}),
    });
    if (repository.private !== false) {
      throw new GitHubError(
        "GITHUB_REPO_FORBIDDEN",
        "Özel GitHub depoları yalnız bağlı ve yetkili hesapla dağıtılabilir",
      );
    }
    return repository;
  });
}

async function publicCommitsOnce(repoUrl, branch, limit, token, scope) {
  const repository = await assertPublicRepository(repoUrl, token, { scope });
  const repoPath = String(repository.full_name || "").split("/").map(encodeURIComponent).join("/");
  if (!repoPath) throw new GitHubError("GITHUB_REPO_FORBIDDEN");
  const query = new URLSearchParams({
    sha: String(branch || repository.default_branch || "main"),
    per_page: String(Math.min(100, Math.max(1, Number(limit) || 50))),
  });
  const payload = await githubRequest(`/repos/${repoPath}/commits?${query}`, token, scope ? { scope } : {});
  return (Array.isArray(payload) ? payload : []).map(toCommit).filter((entry) => entry.sha);
}

/** Herkese açık depo commit'leri; belirteç iptal edilmişse anonim yola düşer. */
export async function publicRepositoryCommits(repoUrl, branch, limit = 50, token = null, { scope } = {}) {
  const key = `commits|${String(repoUrl).toLowerCase().replace(/\.git$/, "").replace(/\/+$/, "")}|${branch ?? ""}|${limit}`;
  return cachedPublic(key, async () => {
    try {
      return await publicCommitsOnce(repoUrl, branch, limit, token, scope);
    } catch (error) {
      if (token && error instanceof GitHubError && error.code === "GITHUB_RECONNECT_REQUIRED") {
        return publicCommitsOnce(repoUrl, branch, limit, null, undefined);
      }
      throw error;
    }
  });
}
