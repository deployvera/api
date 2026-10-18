import crypto from "node:crypto";
import dotenv from "dotenv";
import redisClient from "../config/redis.js";
import sql from "../config/db.js";
import { encrypt, decrypt } from "../config/crypto.js";
import { withUser } from "./db-context.js";

dotenv.config();

const CLIENT_ID = process.env.GITEA_CLIENT_ID || "";
const CLIENT_SECRET = process.env.GITEA_CLIENT_SECRET || "";
const CALLBACK_URL = process.env.GITEA_CALLBACK_URL || "";
const DEPLOY_WEBHOOK_URL = process.env.GITEA_DEPLOY_WEBHOOK_URL || "";
const DEPLOY_WEBHOOK_SECRET = process.env.GITEA_DEPLOY_WEBHOOK_SECRET || "";
const STATE_TTL_SECONDS = 600;
let scopeSupportCache = { checkedAt: 0, supported: false };

function configuredOrigin() {
  const value = String(process.env.GITEA_URL || process.env.INTERNAL_GITEA_PUBLIC_ORIGIN || "").trim();
  if (!value) return null;
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.pathname !== "/" || url.search || url.hash) return null;
    return url.origin;
  } catch {
    return null;
  }
}

const ORIGIN = configuredOrigin();
export const isConfigured = () => Boolean(ORIGIN && CLIENT_ID && CLIENT_SECRET && CALLBACK_URL);
export const origin = () => ORIGIN;
export const host = () => ORIGIN ? new URL(ORIGIN).host.toLowerCase() : null;
export const autoDeployConfigured = () => {
  if (!ORIGIN || !/^[a-f0-9]{64}$/i.test(DEPLOY_WEBHOOK_SECRET)) return false;
  try {
    const url = new URL(DEPLOY_WEBHOOK_URL);
    return ["http:", "https:"].includes(url.protocol)
      && !url.username && !url.password && !url.search && !url.hash;
  } catch {
    return false;
  }
};

async function supportsGranularScopes() {
  if (!ORIGIN) return false;
  if (Date.now() - scopeSupportCache.checkedAt < 60_000) return scopeSupportCache.supported;
  let supported = false;
  try {
    const payload = await response.json().catch(() => ({}));
    const match = response.ok && String(payload.version || "").match(/^(\d+)\.(\d+)/);
    supported = Boolean(match && (Number(match[1]) > 1 || (Number(match[1]) === 1 && Number(match[2]) >= 23)));
  } catch {
    supported = false;
  }
  scopeSupportCache = { checkedAt: Date.now(), supported };
  return supported;
}

export class GiteaOAuthError extends Error {
  constructor(code, message = code, status = null) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

async function parse(response) {
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const code = response.status === 401 ? "GITEA_RECONNECT_REQUIRED"
      : [403, 404].includes(response.status) ? "GITEA_REPO_FORBIDDEN" : "GITEA_UNAVAILABLE";
    throw new GiteaOAuthError(code, payload.message || payload.error_description || `Gitea HTTP ${response.status}`, response.status);
  }
  return payload;
}

  if (!ORIGIN) throw new GiteaOAuthError("GITEA_NOT_CONFIGURED");
  try {
      ...options,
      headers: {
        Accept: "application/json",
        Authorization: `token ${token}`,
        ...(options.body ? { "Content-Type": "application/json" } : {}),
        ...options.headers,
      },
    });
    return { payload: await parse(response), headers: response.headers };
  } catch (error) {
    if (error instanceof GiteaOAuthError) throw error;
    throw new GiteaOAuthError("GITEA_UNAVAILABLE", error.message);
  }
}

  if (!isConfigured()) throw new GiteaOAuthError("GITEA_NOT_CONFIGURED");
  let response;
  try {
    response = await fetch(new URL("/login/oauth/access_token", ORIGIN), {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    throw new GiteaOAuthError("GITEA_UNAVAILABLE", error.message);
  }
  const tokens = await parse(response);
  if (!tokens.access_token) throw new GiteaOAuthError("GITEA_OAUTH_FAILED");
  return tokens;
}

  await withUser(userId, (tx) => tx`
    ON CONFLICT (user_id) DO UPDATE SET
      gitea_user_id = EXCLUDED.gitea_user_id,
      gitea_username = EXCLUDED.gitea_username,
      access_token = EXCLUDED.access_token,
      updated_at = NOW()
  `);
}

const connection = async (userId) =>
  withUser(userId, async (tx) => (await tx`SELECT * FROM gitea_connections`)[0] ?? null);

  if (!isConfigured()) throw new GiteaOAuthError("GITEA_NOT_CONFIGURED");
  const state = crypto.randomBytes(32).toString("base64url");
  await redisClient.set(`gitea:oauth:${state}`, String(userId), { EX: STATE_TTL_SECONDS });
  const url = new URL("/login/oauth/authorize", ORIGIN);
  url.searchParams.set("client_id", CLIENT_ID);
  url.searchParams.set("redirect_uri", CALLBACK_URL);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("state", state);
  // Read is used for account/repository checks; write:repository is needed
  return url.toString();
}

export async function completeOAuth(code, state, expectedUserId) {
  if (!code || !state) throw new GiteaOAuthError("GITEA_OAUTH_FAILED");
  const userId = await redisClient.sendCommand(["GETDEL", `gitea:oauth:${state}`]);
  if (!userId || !expectedUserId || String(userId) !== String(expectedUserId)) throw new GiteaOAuthError("GITEA_STATE_INVALID");
  const tokens = await exchange(String(code));
  const { payload: account } = await request("/user", tokens.access_token);
  return userId;
}

async function validToken(userId) {
}

export async function status(userId) {
  const row = await connection(userId);
  return {
    configured: isConfigured(),
    personalTokenAvailable: Boolean(ORIGIN),
    supportsGranularScopes: await supportsGranularScopes(),
  };
}

/** Connect this DeployVera user with their own least-privilege Gitea PAT.
 * PAT scopes are supported by older Gitea versions that lack granular OAuth scopes.
 */
export async function connectWithPersonalToken(userId, rawToken) {
  const token = String(rawToken || "").trim();
  if (!ORIGIN) throw new GiteaOAuthError("GITEA_NOT_CONFIGURED");
  if (token.length < 20 || token.length > 500 || /\s/.test(token)) {
    throw new GiteaOAuthError("GITEA_TOKEN_INVALID", "Geçerli bir Gitea erişim anahtarı girin");
  }
  const { payload: account } = await request("/user", token);
  if (!Number.isSafeInteger(Number(account.id)) || !account.login) {
    throw new GiteaOAuthError("GITEA_TOKEN_INVALID", "Gitea hesabı doğrulanamadı");
  }
  await saveConnection(userId, token, account);
  return { username: String(account.login) };
}

  const { token } = await validToken(userId);
  const repositories = [];
  for (let page = 1; page <= 10; page += 1) {
    const query = new URLSearchParams({ limit: "50", page: String(page), sort: "updated", affiliation: "owner,collaborator,organization_member" });
    repositories.push(...batch.map((repo) => ({
      id: Number(repo.id), fullName: String(repo.full_name || ""),
      htmlUrl: String(repo.html_url || ""), sshUrl: String(repo.ssh_url || ""),
      private: repo.private === true, defaultBranch: String(repo.default_branch || "main"),
      permissions: {
        write: repo.permissions?.push === true || repo.permissions?.admin === true,
        admin: repo.permissions?.admin === true,
      },
    if (batch.length < 50) break;
    if (page === 10) throw new GiteaOAuthError("GITEA_RESULT_LIMIT");
  }
  return repositories.sort((a, b) => a.fullName.localeCompare(b.fullName));
}

export async function assertRepositoryAccess(userId, repoUrl) {
  }
}

/** Read only package.json from a repository authorized by this Gitea user. */
export async function readPackageManifest(userId, repoUrl, branch) {
  const { token } = await validToken(userId);
  const repository = await assertRepositoryAccess(userId, repoUrl);
  const path = repository.fullName.split("/").map(encodeURIComponent).join("/");
  let payload;
  try {
    ({ payload } = await request(`/repos/${path}/contents/package.json?ref=${encodeURIComponent(String(branch || repository.defaultBranch || "main"))}`, token));
  } catch (error) {
    if (error instanceof GiteaOAuthError && error.status === 404) return null;
    throw error;
  }
  const encoded = String(payload?.content || "").replace(/\s/g, "");
  if (payload?.encoding !== "base64" || encoded.length > 180_000) return null;
  try { return JSON.parse(Buffer.from(encoded, "base64").toString("utf8")); }
  catch { throw new GiteaOAuthError("GITEA_MANIFEST_INVALID", "package.json geçerli JSON değil"); }
}

  const { token } = await validToken(userId);
}

export async function addPushWebhook(userId, repositoryId, name) {
  if (!autoDeployConfigured()) throw new GiteaOAuthError("GITEA_AUTODEPLOY_UNAVAILABLE");
  const { token } = await validToken(userId);
  const repo = (await listRepositories(userId)).find((item) => Number(item.id) === Number(repositoryId));
  const path = repo.fullName.split("/").map(encodeURIComponent).join("/");
  const { payload } = await request(`/repos/${path}/hooks`, token, {
    method: "POST",
    body: JSON.stringify({
      type: "gitea",
      active: true,
      events: ["push"],
    }),
  });
  return payload;
}

export async function cleanupRepositoryAccess(userId, { repositoryId, deployKeyId, webhookId }) {
  if (!deployKeyId && !webhookId) return;
  const { token } = await validToken(userId);
  const repo = (await listRepositories(userId)).find((item) => Number(item.id) === Number(repositoryId));
  if (!repo) return;
  const path = repo.fullName.split("/").map(encodeURIComponent).join("/");
  for (const endpoint of [
    webhookId ? `/repos/${path}/hooks/${encodeURIComponent(webhookId)}` : null,
    deployKeyId ? `/repos/${path}/keys/${encodeURIComponent(deployKeyId)}` : null,
  ].filter(Boolean)) {
    try {
      await request(endpoint, token, { method: "DELETE" });
    } catch (error) {
      if (!(error instanceof GiteaOAuthError) || error.status !== 404) throw error;
    }
  }
}

const toCommit = (entry) => ({
  sha: String(entry?.sha || ""), shortSha: String(entry?.sha || "").slice(0, 7),
  message: String(entry?.commit?.message || "").split("\n")[0].slice(0, 200),
  authorName: entry?.commit?.author?.name ? String(entry.commit.author.name).slice(0, 120) : null,
  authoredAt: entry?.commit?.author?.date || null,
  url: entry?.html_url || null,
});

async function repositoryPath(userId, repositoryId) {
}

export async function listRepositoryBranches(userId, repositoryId) {
  const { token } = await validToken(userId);
  const path = await repositoryPath(userId, repositoryId);
  const { payload } = await request(`/repos/${path}/branches?limit=100`, token);
  return (Array.isArray(payload) ? payload : []).map((item) => String(item?.name || "")).filter(Boolean);
}

export async function listRepositoryCommits(userId, repositoryId, branch, limit = 50) {
  const { token } = await validToken(userId);
  const path = await repositoryPath(userId, repositoryId);
  return (Array.isArray(payload) ? payload : []).map(toCommit).filter((item) => item.sha);
}

export async function repositoryCommit(userId, repositoryId, ref) {
  const { token } = await validToken(userId);
  const path = await repositoryPath(userId, repositoryId);
  const { payload } = await request(`/repos/${path}/git/commits/${encodeURIComponent(ref)}`, token);
  return toCommit(payload);
}

export async function disconnect(userId) {
  await withUser(userId, (tx) => tx`
    UPDATE deployments SET auto_deploy = FALSE, updated_at = NOW()
    WHERE source_provider = 'GITEA'
  `);
  await withUser(userId, (tx) => tx`DELETE FROM gitea_connections`);
}
