/**
 * Codeberg (Forgejo) herkese açık depoları: kimlik bilgisi olmadan okunur.
 * github.js / gitlab.js "public" okuyucularıyla aynı sözleşme (repository-inspection, repository-risk-policy).
 * Yalnız codeberg.org; adres repository-url.js'de owner/repo biçimine indirgenmiş gelir.
 */
const ORIGIN = "https://codeberg.org";
const TIMEOUT_MS = 10_000;
const MAX_ENTRIES = 500;
const MAX_FILE_BYTES = 256_000;

export class CodebergError extends Error {
  constructor(code, message = "Codeberg deposuna ulaşılamadı", status = null) {
    super(message);
    this.name = "CodebergError";
    this.code = code;
    this.status = status;
  }
}

export function repositorySlug(repoUrl) {
  const url = new URL(String(repoUrl || ""));
  const parts = url.pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "").split("/");
  if (url.hostname.toLowerCase() !== "codeberg.org" || parts.length !== 2 || parts.some((p) => !/^[a-z0-9_.-]+$/i.test(p))) {
    throw new CodebergError("REPO_INVALID", "Codeberg deposu owner/repository biçiminde olmalı");
  }
  return parts.map(encodeURIComponent).join("/");
}

async function api(path, { fetchImpl = fetch } = {}) {
  let res;
  try {
    res = await fetchImpl(`${ORIGIN}/api/v1${path}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    throw new CodebergError("PUBLIC_GIT_UNREACHABLE");
  }
  if (res.status === 404) return null;
  if (res.status === 429) throw new CodebergError("PUBLIC_GIT_UNREACHABLE", "Codeberg istek sınırına ulaşıldı, biraz sonra tekrar deneyin", 429);
  if (!res.ok) throw new CodebergError("PUBLIC_GIT_UNREACHABLE", undefined, res.status);
  return res.json();
}

/** Depo yoksa ya da gizliyse reddeder; özel Codeberg depoları desteklenmez. */
export async function assertPublicRepository(repoUrl, options) {
  const slug = repositorySlug(repoUrl);
  const repo = await api(`/repos/${slug}`, options);
  if (!repo || repo.private === true || repo.internal === true) {
    throw new CodebergError("PUBLIC_GIT_AUTH_REQUIRED", "Codeberg deposu bulunamadı ya da herkese açık değil", 404);
  }
  return { slug, defaultBranch: String(repo.default_branch || "main") };
}

export async function listRepositoryBranches(_userId, repoUrl, _publicRepository, options) {
  const { slug } = await assertPublicRepository(repoUrl, options);
  const branches = [];
  for (let page = 1; page <= 4 && branches.length < 200; page += 1) {
    const batch = await api(`/repos/${slug}/branches?limit=50&page=${page}`, options);
    if (!Array.isArray(batch) || !batch.length) break;
    branches.push(...batch.map((b) => String(b?.name || "")).filter(Boolean));
    if (batch.length < 50) break;
  }
  return branches;
}

/** Dalın (yoksa varsayılan dalın) son commit SHA'sı. */
export async function latestCommitSha(repoUrl, branch, options) {
  const { slug, defaultBranch } = await assertPublicRepository(repoUrl, options);
  const ref = String(branch || defaultBranch);
  const found = await api(`/repos/${slug}/branches/${encodeURIComponent(ref)}`, options);
  const sha = String(found?.commit?.id || "");
  if (!/^[0-9a-f]{40,64}$/i.test(sha)) throw new CodebergError("PUBLIC_GIT_BRANCH_NOT_FOUND", "Belirtilen dal depoda bulunamadı", 404);
  return sha;
}

/** Kök dizin listesi + dosya okuyucu ({ encoding: "base64", content }); ref dal ya da SHA olabilir. */
export async function readRepositoryRoot(_userId, repoUrl, ref, _publicRepository, options) {
  const slug = repositorySlug(repoUrl);
  const sha = /^[0-9a-f]{40,64}$/i.test(String(ref || "")) ? String(ref) : await latestCommitSha(repoUrl, ref, options);
  const tree = await api(`/repos/${slug}/git/trees/${sha}?per_page=${MAX_ENTRIES}`, options);
  const items = Array.isArray(tree?.tree) ? tree.tree.slice(0, MAX_ENTRIES) : [];
  const byName = new Map(items.map((item) => [String(item?.path ?? ""), item]));
  const kind = (item) => (String(item?.mode) === "120000" ? "symlink"
    : item?.type === "blob" ? "file" : item?.type === "tree" ? "dir" : item?.type === "commit" ? "submodule" : String(item?.type ?? ""));
  const entries = items.map((item) => ({ name: String(item?.path ?? ""), type: kind(item), size: Number.isFinite(item?.size) ? item.size : null }));
  const readFile = async (name) => {
    const item = byName.get(name);
    if (!item || item.type !== "blob" || (Number.isFinite(item.size) && item.size > MAX_FILE_BYTES)) return null;
    const blob = await api(`/repos/${slug}/git/blobs/${item.sha}`, options);
    return blob?.encoding === "base64" ? { encoding: "base64", content: String(blob.content || "") } : null;
  };
  return { sha, entries, readFile };
}

export async function readPackageManifest(userId, repoUrl, ref, publicRepository, options) {
  const { readFile } = await readRepositoryRoot(userId, repoUrl, ref, publicRepository, options);
  const payload = await readFile("package.json");
  if (!payload) return null;
  try { return JSON.parse(Buffer.from(payload.content.replace(/\s/g, ""), "base64").toString("utf8")); }
  catch { throw new CodebergError("REPO_INVALID", "package.json geçerli JSON değil"); }
}
