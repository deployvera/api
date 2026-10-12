import { internalGiteaApiOrigin, internalGiteaCloneUrl } from "./repository-url.js";

export class GiteaError extends Error {
  constructor(code, message = code) {
    super(message);
    this.code = code;
  }
}

function repositoryPath(repoUrl) {
  if (!internalGiteaCloneUrl(repoUrl)) {
    throw new GiteaError("GITEA_REPO_FORBIDDEN", "Kurum içi Gitea deposu bekleniyor");
  }
  const segments = new URL(repoUrl).pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "").split("/");
  if (segments.length < 2) throw new GiteaError("GITEA_REPO_FORBIDDEN");
  return segments.map(encodeURIComponent).join("/");
}

async function request(path) {
  const origin = internalGiteaApiOrigin();
  if (!origin) throw new GiteaError("GITEA_NOT_CONFIGURED", "Gitea erişimi yapılandırılmamış");
  let response;
  try {
    response = await fetch(new URL(`/api/v1${path}`, origin), {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    throw new GiteaError("GITEA_UNAVAILABLE", error.message);
  }
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const code = [401, 403, 404].includes(response.status) ? "GITEA_REPO_FORBIDDEN" : "GITEA_UNAVAILABLE";
    throw new GiteaError(code, payload.message || `Gitea HTTP ${response.status}`);
  }
  return payload;
}

const toCommit = (entry, repoUrl) => ({
  sha: String(entry?.sha || ""),
  shortSha: String(entry?.sha || "").slice(0, 7),
  message: String(entry?.commit?.message || entry?.message || "").split("\n")[0].slice(0, 200),
  authorName: entry?.commit?.author?.name ? String(entry.commit.author.name).slice(0, 120) : null,
  authoredAt: entry?.commit?.author?.date ? String(entry.commit.author.date) : null,
  url: entry?.html_url ? String(entry.html_url) : `${repoUrl}/commit/${String(entry?.sha || "")}`,
});

/** Allowlist ile yetkilendirilmiş kurum içi depoda token gerektirmeyen commit görünümü. */
export async function listRepositoryCommits(repoUrl, branch, limit = 50) {
  const query = new URLSearchParams({
    sha: String(branch || "main"),
    limit: String(Math.min(100, Math.max(1, Number(limit) || 50))),
    // Liste yalnız commit kimliği/mesajı/yazarı kullanır. Her commit için diff
    // ve imza hesaplatmak büyük depolarda Gitea isteğini zaman aşımına götürür.
    stat: "false",
    verification: "false",
    files: "false",
  });
  const payload = await request(`/repos/${repositoryPath(repoUrl)}/commits?${query}`);
  return (Array.isArray(payload) ? payload : []).map((entry) => toCommit(entry, repoUrl)).filter((entry) => entry.sha);
}

/** Allowlist ile yetkilendirilmiş kurum içi depodaki dalları listeler. */
export async function listRepositoryBranches(repoUrl) {
  const payload = await request(`/repos/${repositoryPath(repoUrl)}/branches?limit=100`);
  return (Array.isArray(payload) ? payload : [])
    .map((entry) => String(entry?.name || ""))
    .filter(Boolean);
}

/** Kısa SHA'yı Gitea'da doğrular ve tam SHA'ya çözer. */
export async function repositoryCommit(repoUrl, ref) {
  // Gitea'nın listeleme yolu ile tek commit yolu farklıdır. İlki
  // `/commits`, tek SHA doğrulaması ise Git data API'sindeki
  // `/git/commits/{sha}` üzerinden yapılır.
  const payload = await request(`/repos/${repositoryPath(repoUrl)}/git/commits/${encodeURIComponent(ref)}`);
  return toCommit(payload, repoUrl);
}
