import crypto from "node:crypto";
import dotenv from "dotenv";
import redisClient from "../config/redis.js";
import sql from "../config/db.js";
import { encrypt, decrypt } from "../config/crypto.js";
import { withUser } from "./db-context.js";
import { clonePassword, validCloneAuthorization } from "./gitea-clone-auth.js";
import { internalMode } from "./internal-mode.js";
import { giteaFetch, retryIdempotent } from "./gitea-upstream.js";
import { cloneCache, invalidateGiteaCloneAccess } from "./gitea-clone-state.js";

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
    const response = await giteaFetch(new URL("/api/v1/version", ORIGIN), { signal: AbortSignal.timeout(5_000) });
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

async function request(path, token, { retry = false, timeoutMs = 15_000, ...options } = {}) {
  if (!ORIGIN) throw new GiteaOAuthError("GITEA_NOT_CONFIGURED");
  // retry yalnız idempotent GET için: geçici hatada (502/503/504, bağlantı) en çok 2 kez yeniden dener.
  if (retry) {
    if (options.method && options.method !== "GET") throw new Error("retry yalnız GET için");
    return retryIdempotent(() => request(path, token, { ...options, timeoutMs }), { signal: options.signal });
  }
  try {
    const response = await giteaFetch(new URL(`/api/v1${path}`, ORIGIN), {
      ...options,
      headers: {
        Accept: "application/json",
        Authorization: `token ${token}`,
        ...(options.body ? { "Content-Type": "application/json" } : {}),
        ...options.headers,
      },
      signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
    });
    return { payload: await parse(response), headers: response.headers };
  } catch (error) {
    if (error.status === 403 && ["POST", "PATCH"].includes(options.method) && /\/hooks(?:\/[^/]+)?$/.test(path)) {
      throw new GiteaOAuthError("GITEA_WEBHOOK_FORBIDDEN", "Webhook için depo yöneticisi yetkisini ve token yazma izinlerini kontrol edin", 403);
    }
    if (error instanceof GiteaOAuthError) throw error;
    throw new GiteaOAuthError("GITEA_UNAVAILABLE", error.message);
  }
}

async function exchange(grant) {
  if (!isConfigured()) throw new GiteaOAuthError("GITEA_NOT_CONFIGURED");
  let response;
  try {
    response = await fetch(new URL("/login/oauth/access_token", ORIGIN), {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: CLIENT_ID,
        client_secret: CLIENT_SECRET,
        ...(typeof grant === "string"
          ? { grant_type: "authorization_code", code: grant, redirect_uri: CALLBACK_URL }
          : grant),
      }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    throw new GiteaOAuthError("GITEA_UNAVAILABLE", error.message);
  }
  const tokens = await parse(response);
  if (!tokens.access_token) throw new GiteaOAuthError("GITEA_OAUTH_FAILED");
  return tokens;
}

const expiresAt = (seconds) => seconds ? new Date(Date.now() + Number(seconds) * 1000) : null;

async function saveConnection(userId, tokens, account) {
  const accessToken = typeof tokens === "string" ? tokens : tokens.access_token;
  const refreshToken = typeof tokens === "string" ? null : tokens.refresh_token || null;
  const accessTokenExpiresAt = typeof tokens === "string" ? null : expiresAt(tokens.expires_in);
  await withUser(userId, (tx) => tx`
    INSERT INTO gitea_connections (user_id, gitea_user_id, gitea_username, access_token, refresh_token, access_token_expires_at)
    VALUES (
      ${userId}, ${account.id}, ${account.login},
      ${encrypt(accessToken, "gitea_connections.access_token")},
      ${refreshToken ? encrypt(refreshToken, "gitea_connections.refresh_token") : null},
      ${accessTokenExpiresAt}
    )
    ON CONFLICT (user_id) DO UPDATE SET
      gitea_user_id = EXCLUDED.gitea_user_id,
      gitea_username = EXCLUDED.gitea_username,
      access_token = EXCLUDED.access_token,
      refresh_token = EXCLUDED.refresh_token,
      access_token_expires_at = EXCLUDED.access_token_expires_at,
      updated_at = NOW()
  `);
  // Yeniden yetkilendirme/yeni token: önbellekteki eski token kararı düşer.
  await invalidateGiteaCloneAccess(userId);
}

const connection = async (userId) =>
  withUser(userId, async (tx) => (await tx`SELECT * FROM gitea_connections`)[0] ?? null);

async function legacyOAuthAllowed(userId) {
  if (internalMode()) return true;
  const [result] = await sql`SELECT internal_gitea_user_allowed(${userId}::uuid) AS allowed`;
  return result?.allowed === true;
}

async function assertConnectorAllowed(userId) {
  if (!(await legacyOAuthAllowed(userId))) throw new GiteaOAuthError("INTERNAL_GIT_ACCESS_FORBIDDEN");
}

export async function startOAuth(userId, allowLegacyAccess = false) {
  await assertConnectorAllowed(userId);
  if (!isConfigured()) throw new GiteaOAuthError("GITEA_NOT_CONFIGURED");
  const granularScopes = await supportsGranularScopes();
  // Older Gitea grants full account access: require connector permission and
  // explicit consent, including allowlisted users on the production panel.
  if (!granularScopes && !(allowLegacyAccess === true && await legacyOAuthAllowed(userId))) {
    throw new GiteaOAuthError("GITEA_SCOPES_UNSUPPORTED");
  }
  const state = crypto.randomBytes(32).toString("base64url");
  await redisClient.set(`gitea:oauth:${state}`, String(userId), { EX: STATE_TTL_SECONDS });
  const url = new URL("/login/oauth/authorize", ORIGIN);
  url.searchParams.set("client_id", CLIENT_ID);
  url.searchParams.set("redirect_uri", CALLBACK_URL);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("state", state);
  // Read is used for account/repository checks; write:repository is needed
  // to install a push webhook. Legacy servers ignore scopes, so none is sent.
  if (granularScopes) url.searchParams.set("scope", "read:user read:repository write:repository");
  return url.toString();
}

export async function completeOAuth(code, state, expectedUserId) {
  if (!code || !state) throw new GiteaOAuthError("GITEA_OAUTH_FAILED");
  const userId = await redisClient.sendCommand(["GETDEL", `gitea:oauth:${state}`]);
  if (!userId || !expectedUserId || String(userId) !== String(expectedUserId)) throw new GiteaOAuthError("GITEA_STATE_INVALID");
  await assertConnectorAllowed(userId);
  const tokens = await exchange(String(code));
  const { payload: account } = await request("/user", tokens.access_token);
  await saveConnection(userId, tokens, account);
  return userId;
}

async function validToken(userId) {
  await assertConnectorAllowed(userId);
  const current = await connection(userId);
  const currentToken = current ? decrypt(current.access_token, "gitea_connections.access_token") : null;
  if (!current || !currentToken) throw new GiteaOAuthError("GITEA_NOT_CONNECTED");
  const currentExpiry = current.access_token_expires_at ? new Date(current.access_token_expires_at).getTime() : null;
  if (!currentExpiry || currentExpiry > Date.now() + 60_000) return { token: currentToken, row: current };

  // Lock this user's connection while refreshing: Gitea can invalidate an
  // already-used refresh token, so concurrent API/clone requests must not
  // race and overwrite each other's token rotation.
  return withUser(userId, async (tx) => {
    const [row] = await tx`SELECT * FROM gitea_connections FOR UPDATE`;
    const token = row ? decrypt(row.access_token, "gitea_connections.access_token") : null;
    if (!row || !token) throw new GiteaOAuthError("GITEA_NOT_CONNECTED");
    const expires = row.access_token_expires_at ? new Date(row.access_token_expires_at).getTime() : null;
    if (!expires || expires > Date.now() + 60_000) return { token, row };

    const refreshToken = row.refresh_token
      ? decrypt(row.refresh_token, "gitea_connections.refresh_token")
      : null;
    if (!refreshToken) throw new GiteaOAuthError("GITEA_RECONNECT_REQUIRED");

    let tokens;
    try {
      tokens = await exchange({ grant_type: "refresh_token", refresh_token: refreshToken });
    } catch (error) {
      if (error instanceof GiteaOAuthError && [400, 401].includes(error.status)) {
        throw new GiteaOAuthError("GITEA_RECONNECT_REQUIRED", "Gitea oturumunun yenileme süresi dolmuş; hesabınızı yeniden bağlayın", error.status);
      }
      throw error;
    }
    if (!tokens.access_token) throw new GiteaOAuthError("GITEA_RECONNECT_REQUIRED");

    const nextRefreshToken = tokens.refresh_token || refreshToken;
    const nextExpiry = expiresAt(tokens.expires_in);
    const encryptedAccessToken = encrypt(tokens.access_token, "gitea_connections.access_token");
    const encryptedRefreshToken = encrypt(nextRefreshToken, "gitea_connections.refresh_token");
    await tx`
      UPDATE gitea_connections
      SET access_token = ${encryptedAccessToken}, refresh_token = ${encryptedRefreshToken},
          access_token_expires_at = ${nextExpiry}, updated_at = NOW()
    `;
    return {
      token: tokens.access_token,
      row: { ...row, access_token: encryptedAccessToken, refresh_token: encryptedRefreshToken,
        access_token_expires_at: nextExpiry },
    };
  });
}

export async function status(userId) {
  const row = await connection(userId);
  let needsReconnect = false;
  if (row) {
    try {
      const { token } = await validToken(userId);
      // Rows created before refresh-token support have no expiry metadata.
      // Validate those once against Gitea so the settings screen can identify
      // an already-expired legacy OAuth token instead of claiming it is fine.
      if (!row.access_token_expires_at) await request("/user", token);
    } catch (error) {
      if (error instanceof GiteaOAuthError && ["GITEA_RECONNECT_REQUIRED", "GITEA_NOT_CONNECTED"].includes(error.code)) {
        needsReconnect = true;
      } else {
        throw error;
      }
    }
  }
  return {
    configured: isConfigured(),
    personalTokenAvailable: Boolean(ORIGIN),
    supportsGranularScopes: await supportsGranularScopes(),
    legacyOAuthAvailable: isConfigured() && await legacyOAuthAllowed(userId),
    connected: Boolean(row), needsReconnect, username: row?.gitea_username ?? null, origin: ORIGIN,
  };
}

/** Connect this DeployVera user with their own least-privilege Gitea PAT.
 * PAT scopes are supported by older Gitea versions that lack granular OAuth scopes.
 */
export async function connectWithPersonalToken(userId, rawToken) {
  await assertConnectorAllowed(userId);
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

export async function listRepositories(userId, { category = "account", search = "" } = {}) {
  const { token } = await validToken(userId);
  const repositories = [];
  for (let page = 1; page <= 10; page += 1) {
    const query = new URLSearchParams({ limit: "50", page: String(page), sort: "updated", affiliation: "owner,collaborator,organization_member" });
    if (category === "public") {
      query.delete("affiliation"); query.set("q", String(search).slice(0, 100));
      query.set("private", "false");
    }
    const { payload } = await request(`${category === "public" ? "/repos/search" : "/user/repos"}?${query}`, token);
    const batch = Array.isArray(payload) ? payload : Array.isArray(payload?.data) ? payload.data : [];
    repositories.push(...batch.map((repo) => ({
      id: Number(repo.id), fullName: String(repo.full_name || ""),
      htmlUrl: String(repo.html_url || ""), sshUrl: String(repo.ssh_url || ""),
      private: repo.private === true, defaultBranch: String(repo.default_branch || "main"),
      permissions: {
        read: true,
        write: repo.permissions?.push === true || repo.permissions?.admin === true,
        admin: repo.permissions?.admin === true,
      },
    })).filter((repo) => Number.isSafeInteger(repo.id) && repo.fullName && repo.htmlUrl && (category !== "public" || !repo.private)));
    if (category === "public") break; // Search is bounded; the user can refine it.
    if (batch.length < 50) break;
    if (page === 10) throw new GiteaOAuthError("GITEA_RESULT_LIMIT");
  }
  return repositories.sort((a, b) => a.fullName.localeCompare(b.fullName));
}

export async function assertRepositoryAccess(userId, repoUrl) {
  const url = new URL(repoUrl);
  if (url.origin !== ORIGIN || url.username || url.password || url.search || url.hash) throw new GiteaOAuthError("GITEA_REPO_FORBIDDEN");
  const parts = url.pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "").split("/");
  if (parts.length !== 2 || parts.some(part => !/^[a-z0-9_.-]+$/i.test(part) || part === "." || part === "..")) throw new GiteaOAuthError("GITEA_REPO_FORBIDDEN");
  const { token } = await validToken(userId);
  // Tarama/dağıtım yolu yavaş ağda geçici hata görebilir: idempotent GET yeniden denenir (en çok 3 deneme x 10 sn).
  const { payload: repo } = await request(`/repos/${parts.map(encodeURIComponent).join("/")}`, token, { retry: true, timeoutMs: 10_000 });
  if (!Number.isSafeInteger(Number(repo.id)) || !repo.full_name) throw new GiteaOAuthError("GITEA_REPO_FORBIDDEN");
  return { id: Number(repo.id), fullName: String(repo.full_name), htmlUrl: String(repo.html_url),
    sshUrl: String(repo.ssh_url || ""), private: repo.private === true,
    defaultBranch: String(repo.default_branch || "main"),
    permissions: { read: true, write: repo.permissions?.push === true, admin: repo.permissions?.admin === true } };
}

export async function repositoryCloneUrl(userId, repositoryId) {
  const base = process.env.GITEA_CLONE_API_URL || process.env.GITEA_CALLBACK_URL || process.env.GITEA_DEPLOY_WEBHOOK_URL || process.env.CONNECTOR_PUBLIC_API_URL;
  if (!base) throw new GiteaOAuthError("GITEA_NOT_CONFIGURED", "GITEA_CLONE_API_URL yapılandırılmalı");
  const url = new URL(`/api/gitea/git/${encodeURIComponent(userId)}/${repositoryId}`, base);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) throw new GiteaOAuthError("GITEA_NOT_CONFIGURED");
  const { token } = await validToken(userId);
  url.username = "deployvera";
  url.password = clonePassword(userId, repositoryId);
  return url.toString();
}

// Token kararı, geçerlilik (yenileme eşiği: bitişten 60 sn önce) dolmadan da en çok 60 sn tutulur.
const tokenTtl = ({ row }) => row?.access_token_expires_at
  ? new Date(row.access_token_expires_at).getTime() - Date.now() - 60_000
  : Infinity;

export async function cloneRepository(userId, repositoryId, authorization, operation, { method, body, signal, protocol }) {
  // Önce klon kimlik bilgisi: URL'deki userId ile validToken (OAuth yenileme + DB yazımı) tetiklenmez
  // ve bağlantı durumu (bağlı/bağlı değil) yetkisiz çağırana sızmaz.
  if (!validCloneAuthorization(authorization, userId, repositoryId)) throw new GiteaOAuthError("GITEA_REPO_FORBIDDEN");
  // Token kararı ve repositoryId -> full_name 60 sn önbelleklenir; iptal olayları (bağlantı kesme/yenileme,
  // ajan kimlik bilgisi iptali) önbelleği hemen düşürür (gitea-clone-state.js).
  const { token, row } = await cloneCache.remember(userId, "token", () => validToken(userId), { ttlFor: tokenTtl });
  const fullName = await cloneCache.remember(userId, `repo:${repositoryId}`, async () => {
    // Yalnız idempotent GET; kısa zaman aşımı, en çok 2 yeniden deneme.
    const { payload: repo } = await request(`/repositories/${repositoryId}`, token, { retry: true, timeoutMs: 10_000, signal });
    if (Number(repo.id) !== Number(repositoryId) || !/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(repo.full_name || "")) throw new GiteaOAuthError("GITEA_REPO_FORBIDDEN");
    return repo.full_name;
  });
  const url = new URL(`/${fullName.split("/").map(encodeURIComponent).join("/")}.git/${operation}`, ORIGIN);
  if (method === "GET") url.searchParams.set("service", "git-upload-pack");
  const send = () => giteaFetch(url, { method, redirect: "error", signal,
    headers: { Authorization: `Basic ${Buffer.from(`${row.gitea_username}:${token}`).toString("base64")}`,
      ...(method === "POST" ? { "Content-Type": "application/x-git-upload-pack-request" } : {}),
      ...(protocol === "version=2" ? { "Git-Protocol": protocol } : {}) },
    ...(method === "POST" ? { body } : {}) });
  try {
    // git-upload-pack POST asla yeniden denenmez (gövde tüketilir, istek idempotent değildir).
    return method === "GET" ? await retryIdempotent(send, { signal }) : await send();
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new GiteaOAuthError("GITEA_UNAVAILABLE", error?.message || "Gitea erişilemiyor");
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

/** Bounded root listing + single-file reads for deployment detection, authorized exactly like readPackageManifest. */
export async function readRepositoryRoot(userId, repoUrl, branch) {
  const { token } = await validToken(userId);
  const repository = await assertRepositoryAccess(userId, repoUrl);
  const path = repository.fullName.split("/").map(encodeURIComponent).join("/");
  const rawRef = String(branch || repository.defaultBranch || "main");
  // contents API Gitea 1.21'de her girdi için son-commit bilgisi hesaplar ve büyük depolarda zaman aşımına düşer;
  // git/trees + git/blobs ucuzdur. Ref dal adı ya da commit SHA olabilir (Gitea ikisini de çözer).
  const optional = async (suffix) => {
    try { return (await request(`/repos/${path}/git/${suffix}`, token, { retry: true, timeoutMs: 10_000 })).payload; }
    catch (error) {
      if (error instanceof GiteaOAuthError && error.status === 404) return null;
      throw error;
    }
  };
  const get404 = async (suffix) => {
    try { return (await request(`/repos/${path}/${suffix}`, token, { retry: true, timeoutMs: 10_000 })).payload; }
    catch (error) {
      if (error instanceof GiteaOAuthError && error.status === 404) return null;
      throw error;
    }
  };
  // "feature/x" gibi eğik çizgili dal adı trees yolunda çözülmez: SHA değilse önce dal (yoksa etiket) commit SHA'sına çevrilir.
  let ref = encodeURIComponent(rawRef);
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(rawRef)) {
    const resolved = (await get404(`branches/${encodeURIComponent(rawRef)}`))?.commit?.id
      || (await get404(`tags/${encodeURIComponent(rawRef)}`))?.commit?.sha;
    if (!resolved) return { entries: [], readFile: async () => null };
    ref = encodeURIComponent(String(resolved));
  }
  const kind = (item) => (String(item?.mode) === "120000" ? "symlink"
    : item?.type === "blob" ? "file" : item?.type === "tree" ? "dir" : item?.type === "commit" ? "submodule" : String(item?.type ?? ""));
  const raw = [];
  // Sunucu sayfa boyutunu kısabilir (max_response_items): total_count'a kadar sayfalanır, 1000 girdide durur.
  for (let page = 1; page <= 20 && raw.length < 1000; page += 1) {
    const tree = await optional(`trees/${ref}?per_page=1000&page=${page}`);
    const batch = Array.isArray(tree?.tree) ? tree.tree : [];
    raw.push(...batch);
    if (!batch.length || !tree.truncated && raw.length >= Number(tree.total_count || 0)) break;
  }
  const items = raw.slice(0, 1000);
  const entries = items.map((item) => ({ name: String(item?.path ?? ""), type: kind(item), size: item?.size }));
  const MAX_BLOB_BYTES = 1024 * 1024;
  const readFile = async (name) => {
    const item = items.find((candidate) => candidate?.path === name);
    if (!item || item.type !== "blob" || String(item.mode) === "120000") return null;
    const size = Number.isFinite(item.size) ? item.size : null;
    // Çok büyük blob indirilmez; içeriksiz yük çağıranlarda "çözümlenemedi" (too_large / atla) olarak işlenir.
    if (size !== null && size > MAX_BLOB_BYTES) return { type: "file", name, size, encoding: "none", content: null };
    const blob = await optional(`blobs/${encodeURIComponent(item.sha)}`);
    if (!blob || typeof blob.content !== "string") return null;
    return { type: "file", name, size: Number.isFinite(blob.size) ? blob.size : size, encoding: blob.encoding === "base64" ? "base64" : String(blob.encoding || ""), content: blob.content, sha: item.sha };
  };
  return { entries, readFile };
}

/** Per-repository hook secret; the shared deploy secret is never given to user repositories. */
export function pushWebhookSecret(repositoryId) {
  if (!/^[a-f0-9]{64}$/i.test(DEPLOY_WEBHOOK_SECRET) || !Number.isSafeInteger(repositoryId) || repositoryId <= 0) return "";
  return crypto.createHmac("sha256", DEPLOY_WEBHOOK_SECRET).update(`gitea-push:${repositoryId}`).digest("hex");
}

export async function addPushWebhook(userId, repositoryId, name) {
  if (!autoDeployConfigured()) throw new GiteaOAuthError("GITEA_AUTODEPLOY_UNAVAILABLE");
  const { token } = await validToken(userId);
  const repo = (await listRepositories(userId)).find((item) => Number(item.id) === Number(repositoryId));
  if (!repo?.permissions.admin) throw new GiteaOAuthError("GITEA_WEBHOOK_FORBIDDEN", "Bu depoda webhook oluşturma yetkisi yok");
  const path = repo.fullName.split("/").map(encodeURIComponent).join("/");
  const { payload } = await request(`/repos/${path}/hooks`, token, {
    method: "POST",
    body: JSON.stringify({
      type: "gitea",
      active: true,
      events: ["push"],
      config: { url: DEPLOY_WEBHOOK_URL, content_type: "json", secret: pushWebhookSecret(Number(repo.id)) },
    }),
  });
  return payload;
}

/** Hook'u depoya özel sırla günceller; eski paylaşılan sırla kurulmuş hook'lar da bu yoldan geçer. */
export async function updatePushWebhook(userId, repositoryId, hookId) {
  if (!autoDeployConfigured()) throw new GiteaOAuthError("GITEA_AUTODEPLOY_UNAVAILABLE");
  const { token } = await validToken(userId);
  const repo = (await listRepositories(userId)).find((item) => Number(item.id) === Number(repositoryId));
  if (!repo?.permissions.admin) throw new GiteaOAuthError("GITEA_WEBHOOK_FORBIDDEN", "Bu depoda webhook güncelleme yetkisi yok");
  const path = repo.fullName.split("/").map(encodeURIComponent).join("/");
  const { payload } = await request(`/repos/${path}/hooks/${encodeURIComponent(hookId)}`, token, {
    method: "PATCH",
    body: JSON.stringify({
      active: true,
      events: ["push"],
      config: { url: DEPLOY_WEBHOOK_URL, content_type: "json", secret: pushWebhookSecret(Number(repo.id)) },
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
  const { token } = await validToken(userId);
  const { payload: repository } = await request(`/repositories/${encodeURIComponent(repositoryId)}`, token, { retry: true, timeoutMs: 10_000 });
  if (Number(repository.id) !== Number(repositoryId) || !/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(repository.full_name || "")) throw new GiteaOAuthError("GITEA_REPO_FORBIDDEN");
  return repository.full_name.split("/").map(encodeURIComponent).join("/");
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
  const query = new URLSearchParams({ sha: String(branch || "main"), limit: String(Math.min(100, Math.max(1, Number(limit) || 50))), stat: "false", verification: "false", files: "false" });
  const { payload } = await request(`/repos/${path}/commits?${query}`, token, { retry: true, timeoutMs: 10_000 });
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
  await invalidateGiteaCloneAccess(userId);
}
