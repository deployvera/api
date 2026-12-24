import crypto from "node:crypto";
import dotenv from "dotenv";
import redisClient from "../config/redis.js";
import sql from "../config/db.js";
import { encrypt, decrypt } from "../config/crypto.js";
import { withUser } from "./db-context.js";
import { generateDeployKey, webhookSecretHash } from "./gitlab-crypto.js";
import { GitLabError, gitlabRequest, parseResponse, refreshFailure } from "./gitlab-http.js";

export { generateDeployKey, webhookSecretHash } from "./gitlab-crypto.js";

dotenv.config();

const CLIENT_ID = process.env.GITLAB_CLIENT_ID || "";
const CLIENT_SECRET = process.env.GITLAB_CLIENT_SECRET || "";
const CALLBACK_URL = process.env.GITLAB_CALLBACK_URL || "";
const WEBHOOK_URL = process.env.GITLAB_DEPLOY_WEBHOOK_URL || "";
const STATE_TTL_SECONDS = 600;

function trustedOrigin() {
  const value = process.env.GITLAB_URL || "https://gitlab.com";
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== "https:" || url.username || url.password || url.port || url.pathname !== "/") return null;
  return url.origin;
}

const ORIGIN = trustedOrigin();
export const isConfigured = () => Boolean(ORIGIN && CLIENT_ID && CLIENT_SECRET && CALLBACK_URL && WEBHOOK_URL);
export const host = () => ORIGIN ? new URL(ORIGIN).hostname : null;

export { GitLabError };

// Idempotent GET çağrıları geçici hatada (ağ, zaman aşımı, 502/503/504) en çok 3 kez denenir.
const request = (path, token, options = {}) =>
  gitlabRequest(ORIGIN, path, token, { retry: !options.method || options.method === "GET", ...options });

async function exchange(params) {
  if (!isConfigured()) throw new GitLabError("GITLAB_NOT_CONFIGURED");
  let response;
  try {
    response = await fetch(`${ORIGIN}/oauth/token`, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET, ...params }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    throw new GitLabError("GITLAB_UNAVAILABLE", error.message);
  }
  return parseResponse(response);
}

const expiresAt = (seconds) => seconds ? new Date(Date.now() + Number(seconds) * 1000) : null;

async function saveConnection(userId, tokens, account) {
  await withUser(userId, (tx) => tx`
    INSERT INTO gitlab_connections (
      user_id, gitlab_user_id, gitlab_username, access_token, refresh_token, access_token_expires_at
    ) VALUES (
      ${userId}, ${account.id}, ${account.username},
      ${encrypt(tokens.access_token, "gitlab_connections.access_token")},
      ${tokens.refresh_token ? encrypt(tokens.refresh_token, "gitlab_connections.refresh_token") : null},
      ${expiresAt(tokens.expires_in)}
    )
    ON CONFLICT (user_id) DO UPDATE SET
      gitlab_user_id = EXCLUDED.gitlab_user_id,
      gitlab_username = EXCLUDED.gitlab_username,
      access_token = EXCLUDED.access_token,
      refresh_token = EXCLUDED.refresh_token,
      access_token_expires_at = EXCLUDED.access_token_expires_at,
      updated_at = NOW()
  `);
}

const connection = async (userId) =>
  withUser(userId, async (tx) => (await tx`SELECT * FROM gitlab_connections`)[0] ?? null);

export async function startOAuth(userId) {
  if (!isConfigured()) throw new GitLabError("GITLAB_NOT_CONFIGURED");
  const state = crypto.randomBytes(32).toString("base64url");
  await redisClient.set(`gitlab:oauth:${state}`, String(userId), { EX: STATE_TTL_SECONDS });
  const url = new URL("/oauth/authorize", ORIGIN);
  url.searchParams.set("client_id", CLIENT_ID);
  url.searchParams.set("redirect_uri", CALLBACK_URL);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("state", state);
  // Deploy key ve proje webhook'unu kullanıcı adına kurabilmek için api gerekir.
  url.searchParams.set("scope", "api read_user read_repository");
  return url.toString();
}

export async function completeOAuth(code, state, expectedUserId) {
  if (!code || !state) throw new GitLabError("GITLAB_OAUTH_FAILED");
  const userId = await redisClient.sendCommand(["GETDEL", `gitlab:oauth:${state}`]);
  if (!userId || !expectedUserId || String(userId) !== String(expectedUserId)) {
    throw new GitLabError("GITLAB_STATE_INVALID");
  }
  const tokens = await exchange({ grant_type: "authorization_code", code: String(code), redirect_uri: CALLBACK_URL });
  const { payload: account } = await request("/user", tokens.access_token);
  await saveConnection(userId, tokens, account);
  return userId;
}

async function validToken(userId) {
  const row = await connection(userId);
  if (!row) throw new GitLabError("GITLAB_NOT_CONNECTED");
  let token = decrypt(row.access_token, "gitlab_connections.access_token");
  if (!token) throw new GitLabError("GITLAB_NOT_CONNECTED");
  const expires = row.access_token_expires_at ? new Date(row.access_token_expires_at).getTime() : null;
  if (!expires || expires > Date.now() + 60_000) return { token, row };
  const refreshToken = decrypt(row.refresh_token, "gitlab_connections.refresh_token");
  if (!refreshToken) throw new GitLabError("GITLAB_RECONNECT_REQUIRED");
  let tokens;
  try {
    tokens = await exchange({ grant_type: "refresh_token", refresh_token: refreshToken });
  } catch (error) {
    throw refreshFailure(error);
  }
  await saveConnection(userId, tokens, { id: row.gitlab_user_id, username: row.gitlab_username });
  token = tokens.access_token;
  return { token, row: await connection(userId) };
}

export async function status(userId) {
  const row = await connection(userId);
  return { configured: isConfigured(), connected: Boolean(row), username: row?.gitlab_username ?? null, origin: ORIGIN };
}

export async function listRepositories(userId) {
  const { token } = await validToken(userId);
  const repositories = [];
  for (let page = 1; page <= 10; page += 1) {
    const query = new URLSearchParams({ membership: "true", simple: "true", per_page: "100", page: String(page), order_by: "last_activity_at" });
    const { payload, headers } = await request(`/projects?${query}`, token);
    for (const repo of payload) repositories.push({
      id: repo.id,
      fullName: repo.path_with_namespace,
      htmlUrl: repo.web_url,
      sshUrl: repo.ssh_url_to_repo,
      private: repo.visibility !== "public",
      defaultBranch: repo.default_branch || "main",
    });
    if (!headers.get("x-next-page")) break;
  }
  return repositories;
}

export async function assertRepositoryAccess(userId, repoUrl) {
  const normalized = String(repoUrl).replace(/\.git$/i, "").replace(/\/$/, "").toLowerCase();
  const repository = (await listRepositories(userId)).find(
    (item) => item.htmlUrl.replace(/\.git$/i, "").replace(/\/$/, "").toLowerCase() === normalized,
  );
  if (!repository) throw new GitLabError("GITLAB_REPO_FORBIDDEN", "GitLab deposuna erişim izni yok");
  return repository;
}

/** PUBLIC yolu yalnız GitLab'dan anonim okunabildiği doğrulanan projeleri kabul eder. */
export async function assertPublicRepository(repoUrl) {
  if (!ORIGIN) throw new GitLabError("GITLAB_NOT_CONFIGURED");
  let url;
  try {
    url = new URL(String(repoUrl || ""));
  } catch {
    throw new GitLabError("GITLAB_REPO_FORBIDDEN", "Geçersiz GitLab depo adresi");
  }
  if (url.origin !== ORIGIN) {
    throw new GitLabError("GITLAB_REPO_FORBIDDEN", "Geçersiz GitLab depo adresi");
  }
  const projectPath = url.pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "");
  if (!projectPath.includes("/")) {
    throw new GitLabError("GITLAB_REPO_FORBIDDEN", "Geçersiz GitLab depo adresi");
  }
  let response;
  try {
    response = await fetch(`${ORIGIN}/api/v4/projects/${encodeURIComponent(projectPath)}`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    throw new GitLabError("GITLAB_UNAVAILABLE", error.message);
  }
  const payload = await response.json().catch(() => ({}));
  if (response.status === 404 || response.status === 403) {
    throw new GitLabError(
      "GITLAB_REPO_FORBIDDEN",
      "Özel GitLab depoları yalnız bağlı ve yetkili hesapla dağıtılabilir",
      response.status,
    );
  }
  if (!response.ok) {
    throw new GitLabError(
      "GITLAB_UNAVAILABLE",
      payload.message || `GitLab HTTP ${response.status}`,
      response.status,
    );
  }
  if (payload.visibility !== "public") {
    throw new GitLabError(
      "GITLAB_REPO_FORBIDDEN",
      "Özel GitLab depoları yalnız bağlı ve yetkili hesapla dağıtılabilir",
      response.status,
    );
  }
  return payload;
}

/** Read only package.json for a repository the caller can deploy. */
export async function readPackageManifest(userId, repoUrl, branch, publicRepository = false) {
  let repository;
  let token = null;
  if (publicRepository) repository = await assertPublicRepository(repoUrl);
  else {
    ({ token } = await validToken(userId));
    repository = await assertRepositoryAccess(userId, repoUrl);
  }
  if (!repository?.id) throw new GitLabError("GITLAB_REPO_FORBIDDEN");
  let payload;
  try {
    ({ payload } = await request(`/projects/${encodeURIComponent(String(repository.id))}/repository/files/package.json?ref=${encodeURIComponent(String(branch || repository.default_branch || "main"))}`, token));
  } catch (error) {
    if (error instanceof GitLabError && error.status === 404) return null;
    throw error;
  }
  const encoded = String(payload?.content || "").replace(/\s/g, "");
  if (payload?.encoding !== "base64" || encoded.length > 180_000) return null;
  try { return JSON.parse(Buffer.from(encoded, "base64").toString("utf8")); }
  catch { throw new GitLabError("GITLAB_MANIFEST_INVALID", "package.json geçerli JSON değil"); }
}

/**
 * Bounded root listing (at most 3 pages of 100) + single-file reads for deployment detection.
 * Authorization is identical to readPackageManifest; only regular files in the root are read.
 */
export async function readRepositoryRoot(userId, repoUrl, branch, publicRepository = false) {
  let repository;
  let token = null;
  if (publicRepository) repository = await assertPublicRepository(repoUrl);
  else {
    ({ token } = await validToken(userId));
    repository = await assertRepositoryAccess(userId, repoUrl);
  }
  if (!repository?.id) throw new GitLabError("GITLAB_REPO_FORBIDDEN");
  const project = encodeURIComponent(String(repository.id));
  const ref = encodeURIComponent(String(branch || repository.default_branch || "main"));
  const optional = async (path) => {
    try { return await request(path, token); }
    catch (error) {
      if (error instanceof GitLabError && error.status === 404) return null;
      throw error;
    }
  };
  const entries = [];
  for (let page = 1; page <= 3; page += 1) {
    const result = await optional(`/projects/${project}/repository/tree?ref=${ref}&per_page=100&page=${page}`);
    if (!result) break;
    for (const item of Array.isArray(result.payload) ? result.payload : []) {
      const type = item?.type === "tree" ? "dir" : item?.type === "commit" ? "submodule" : item?.type === "blob" ? (item.mode === "120000" ? "symlink" : "file") : "";
      entries.push({ name: String(item?.name ?? ""), type });
    }
    if (!result.headers?.get?.("x-next-page")) break;
  }
  const readFile = async (name) => (await optional(`/projects/${project}/repository/files/${encodeURIComponent(name)}?ref=${ref}`))?.payload ?? null;
  return { entries, readFile };
}

const toCommit = (entry) => ({
  sha: String(entry?.id || entry?.sha || ""),
  shortSha: String(entry?.short_id || entry?.id || entry?.sha || "").slice(0, 7),
  message: String(entry?.title || entry?.message || "").split("\n")[0].slice(0, 200),
  authorName: entry?.author_name ? String(entry.author_name).slice(0, 120) : null,
  authoredAt: entry?.authored_date ? String(entry.authored_date) : null,
  url: entry?.web_url ? String(entry.web_url) : null,
});

/** Bağlı GitLab projesinin dal geçmişindeki son commit'leri döndürür. */
export async function listRepositoryCommits(userId, projectId, branch, limit = 50, publicRepository = false) {
  const token = publicRepository ? null : (await validToken(userId)).token;
  const query = new URLSearchParams({
    ref_name: String(branch || "main"),
    per_page: String(Math.min(100, Math.max(1, Number(limit) || 50))),
  });
  const { payload } = await request(
    `/projects/${encodeURIComponent(projectId)}/repository/commits?${query}`,
    token,
  );
  return (Array.isArray(payload) ? payload : []).map(toCommit).filter((entry) => entry.sha);
}

/** Bağlı GitLab projesindeki dalları native seçim alanı için listeler. */
export async function listRepositoryBranches(userId, projectId, publicRepository = false) {
  const token = publicRepository ? null : (await validToken(userId)).token;
  const branches = [];
  for (let page = 1; page <= 10; page += 1) {
    const query = new URLSearchParams({ per_page: "100", page: String(page) });
    const { payload, headers } = await request(
      `/projects/${encodeURIComponent(projectId)}/repository/branches?${query}`,
      token,
    );
    const batch = Array.isArray(payload) ? payload : [];
    branches.push(...batch.map((entry) => String(entry?.name || "")).filter(Boolean));
    if (!headers.get("x-next-page")) break;
  }
  return branches;
}

/** Kısa SHA'yı sağlayıcıda doğrular ve dağıtım için tam SHA'ya çözer. */
export async function repositoryCommit(userId, projectId, ref) {
  const { token } = await validToken(userId);
  const { payload } = await request(
    `/projects/${encodeURIComponent(projectId)}/repository/commits/${encodeURIComponent(ref)}`,
    token,
  );
  return toCommit(payload);
}

/** SHA'nın yapılandırılmış dalda bulunduğunu GitLab'in `refs?type=branch` uç noktasıyla doğrular. */
export async function commitReachableFromBranch(userId, projectId, sha, branch) {
  const { token } = await validToken(userId);
  for (let page = 1; page <= 10; page += 1) {
    const { payload, headers } = await request(
      `/projects/${encodeURIComponent(projectId)}/repository/commits/${encodeURIComponent(sha)}/refs?type=branch&per_page=100&page=${page}`,
      token,
    );
    const refs = Array.isArray(payload) ? payload : [];
    if (refs.some((entry) => entry?.name === branch)) return true;
    if (!headers?.get?.("x-next-page")) break;
  }
  return false;
}

export async function addDeployKey(userId, projectId, publicKey, title) {
  const { token } = await validToken(userId);
  const { payload } = await request(`/projects/${encodeURIComponent(projectId)}/deploy_keys`, token, {
    method: "POST", body: JSON.stringify({ title, key: publicKey, can_push: false }),
  });
  return payload;
}

export async function addWebhook(userId, projectId, tokenValue) {
  const { token } = await validToken(userId);
  const { payload } = await request(`/projects/${encodeURIComponent(projectId)}/hooks`, token, {
    method: "POST",
    body: JSON.stringify({ url: WEBHOOK_URL, token: tokenValue, push_events: true, enable_ssl_verification: true }),
  });
  return payload;
}

export async function cleanupRepositoryAccess(userId, { projectId, deployKeyId, webhookId }) {
  const { token } = await validToken(userId);
  const remove = async (path) => {
    try { await request(path, token, { method: "DELETE" }); } catch (error) {
      if (!(error instanceof GitLabError) || error.status !== 404) throw error;
    }
  };
  if (webhookId) await remove(`/projects/${projectId}/hooks/${webhookId}`);
  if (deployKeyId) await remove(`/projects/${projectId}/deploy_keys/${deployKeyId}`);
}

export async function webhookTarget(secret, payload) {
  if (!secret || payload?.object_kind !== "push" || payload?.project?.id == null || !payload.ref?.startsWith("refs/heads/")) return null;
  const branch = payload.ref.slice("refs/heads/".length);
  const [row] = await sql`
    SELECT * FROM gitlab_deployment_for_webhook(
      ${webhookSecretHash(secret)}, ${Number(payload.project.id)}, ${branch}
    )
  `;
  if (!row) return null;
  try {
    const repository = await assertRepositoryAccess(row.user_id, row.repo_url);
    return Number(repository.id) === Number(payload.project.id) ? row : null;
  } catch (error) {
    if (error instanceof GitLabError && [
      "GITLAB_NOT_CONNECTED",
      "GITLAB_RECONNECT_REQUIRED",
      "GITLAB_REPO_FORBIDDEN",
    ].includes(error.code)) return null;
    throw error;
  }
}

export async function disconnect(userId) {
  const row = await connection(userId);
  if (row && ORIGIN) {
    const token = decrypt(row.access_token, "gitlab_connections.access_token");
    if (token) {
      await fetch(`${ORIGIN}/oauth/revoke`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET, token }),
        signal: AbortSignal.timeout(15_000),
      }).catch(() => {});
    }
  }
  await withUser(userId, (tx) => tx`
    UPDATE deployments
    SET auto_deploy = FALSE, updated_at = NOW()
    WHERE source_provider = 'GITLAB'
  `);
  await withUser(userId, (tx) => tx`DELETE FROM gitlab_connections`);
}

/** Motor çalışma zamanı için kısa ömürlü okuma belirteci (yenilemeyi validToken yapar); yalnız git klonu için, kalıcı yazılmaz. */
export async function readToken(userId) {
  return (await validToken(userId)).token;
}
