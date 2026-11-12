// GitHub REST yardımcıları: Redis/veritabanı bağımlılığı yoktur, bu yüzden sahte
// fetch ile doğrudan test edilebilir. İstemci tarafı sınıflandırma ve günlük
// kuralları burada tek yerde durur.
const API_VERSION = "2022-11-28";
const LOG_WINDOW_MS = 60_000;
const LOG_MAX_ENTRIES = 200;
const LOG_MESSAGE_MAX = 200;
const RATE_LIMIT_MESSAGE = /rate limit|abuse/i;
const KNOWN_REPO_SEGMENTS = new Set(["commits", "branches", "contents"]);
const KNOWN_PATH_WORDS = new Set(["user", "installations", "repositories", "applications", "login", "oauth", "access_token"]);

export class GitHubError extends Error {
    super(message);
    this.code = code;
    this.status = status;
  }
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
  return new GitHubError(code, message, response.status);
}

  try {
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
  });
}

  const repoPath = String(repository.full_name || "").split("/").map(encodeURIComponent).join("/");
  if (!repoPath) throw new GitHubError("GITHUB_REPO_FORBIDDEN");
  const query = new URLSearchParams({
    sha: String(branch || repository.default_branch || "main"),
    per_page: String(Math.min(100, Math.max(1, Number(limit) || 50))),
  });
  return (Array.isArray(payload) ? payload : []).map(toCommit).filter((entry) => entry.sha);
}

/** Herkese açık depo commit'leri; belirteç iptal edilmişse anonim yola düşer. */
    }
}
