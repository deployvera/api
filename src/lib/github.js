import crypto from "crypto";
import dotenv from "dotenv";
import redisClient from "../config/redis.js";
import { encrypt, decrypt } from "../config/crypto.js";
import { withUser } from "./db-context.js";
import { findAuthorizedRepository, grantRevocationRequest } from "./github-authorization.js";
import { installationAuthorizationUrl } from "./github-installation.js";
import {
  GitHubError, githubRequest, assertPublicRepository, publicRepositoryCommits, toCommit,
  networkFailure, httpFailure, configureGitHubRuntime, githubRuntimeConfig, forgetGitHubScope,
  runInBackground,
} from "./github-api.js";

import { publicRepositoryViaGit, publicBranchesViaGit, restOrGit } from "./github-lsremote.js";

export { GitHubError, assertPublicRepository, runInBackground };

/**
 * Herkese açık depo kontrolü. Belirteç yoksa anonim REST kotası (IP başına 60/saat, herkesle paylaşılır)
 * yerine git smart HTTP kullanılır; belirteçle REST kota dolarsa yine ona düşer.
 */
async function assertPublicRepositoryResilient(userId, repoUrl, token) {
  if (!token) return publicRepositoryViaGit(repoUrl);
  return restOrGit(() => assertPublicRepository(repoUrl, token, { scope: userScope(userId) }), () => publicRepositoryViaGit(repoUrl));
}

dotenv.config();
// Kendi GitHub bütçemiz Redis'te sayılır; Redis yoksa süreç içi sayaca düşer.
configureGitHubRuntime({ redis: redisClient });

const userScope = (userId) => `user:${userId}`;
/** Kullanıcıya ait istek: bütçe/eşzamanlılık/soğuma kullanıcı kapsamında uygulanır. */
async function gh(userId, path, token, options = {}) {
  try {
    return await githubRequest(path, token, { ...options, scope: token ? userScope(userId) : "anon" });
  } catch (error) {
    // Belirteç geçersizse eski yetki listesi de geçersizdir.
    if (error instanceof GitHubError && error.code === "GITHUB_RECONNECT_REQUIRED") invalidateRepositories(userId);
    throw error;
  }
}

const CLIENT_ID = process.env.GITHUB_CLIENT_ID || "";
const CLIENT_SECRET = process.env.GITHUB_CLIENT_SECRET || "";
const CALLBACK_URL = process.env.GITHUB_CALLBACK_URL || "";
const APP_SLUG = process.env.GITHUB_APP_SLUG || "";
const AUTHORIZE_ON_INSTALL = /^(1|true|yes)$/i.test(
  String(process.env.GITHUB_AUTHORIZE_ON_INSTALL || ""),
);
const STATE_TTL_SECONDS = 600;

export const isConfigured = () => Boolean(CLIENT_ID && CLIENT_SECRET && CALLBACK_URL && APP_SLUG);
export const installUrl = () => APP_SLUG ? `https://github.com/apps/${encodeURIComponent(APP_SLUG)}/installations/new` : null;

async function exchange(params) {
  const path = "/login/oauth/access_token";
  let response;
  try {
    response = await fetch(`https://github.com${path}`, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET, ...params }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    throw networkFailure(path, error);
  }
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const failure = httpFailure({ path, response, payload, authenticated: false });
    if (failure.code === "GITHUB_RATE_LIMITED" || response.status >= 500) throw failure;
  }
  if (!response.ok || payload.error || !payload.access_token) {
    // Yenileme belirteci geçersiz/iptal/süresi dolmuşsa kullanıcı yeniden bağlanmalıdır.
    const refreshRejected = params.grant_type === "refresh_token" && payload.error === "bad_refresh_token";
    throw new GitHubError(
      refreshRejected ? "GITHUB_RECONNECT_REQUIRED" : "GITHUB_OAUTH_FAILED",
      payload.error_description || payload.error || "OAuth exchange failed",
      response.status,
    );
  }
  return payload;
}

const expiresAt = (seconds) => seconds ? new Date(Date.now() + Number(seconds) * 1000) : null;

async function saveConnection(userId, tokens, account) {
  await withUser(userId, (tx) => tx`
    INSERT INTO github_connections (
      user_id, github_user_id, github_login, access_token, refresh_token,
      access_token_expires_at, refresh_token_expires_at
    ) VALUES (
      ${userId}, ${account.id}, ${account.login},
      ${encrypt(tokens.access_token, "github_connections.access_token")},
      ${encrypt(tokens.refresh_token, "github_connections.refresh_token")},
      ${expiresAt(tokens.expires_in)}, ${expiresAt(tokens.refresh_token_expires_in)}
    )
    ON CONFLICT (user_id) DO UPDATE SET
      github_user_id = EXCLUDED.github_user_id,
      github_login = EXCLUDED.github_login,
      access_token = EXCLUDED.access_token,
      refresh_token = EXCLUDED.refresh_token,
      access_token_expires_at = EXCLUDED.access_token_expires_at,
      refresh_token_expires_at = EXCLUDED.refresh_token_expires_at,
      updated_at = NOW()
  `);
}

async function connection(userId) {
  return withUser(userId, async (tx) => (await tx`SELECT * FROM github_connections`)[0] ?? null);
}

export async function startOAuth(userId) {
  if (!isConfigured()) throw new GitHubError("GITHUB_NOT_CONFIGURED");
  const state = crypto.randomBytes(32).toString("base64url");
  await redisClient.set(`github:oauth:${state}`, String(userId), { EX: STATE_TTL_SECONDS });
  if (AUTHORIZE_ON_INSTALL) {
    // GitHub App'te "Request user authorization (OAuth) during installation"
    // etkindir. Kullanıcı tek akışta hesap/organizasyon ve repo kapsamını seçer;
    // GitHub ardından mevcut OAuth callback'imize code + state ile döner.
    return installationAuthorizationUrl(APP_SLUG, state);
  }

  // GitHub App ayarı etkinleştirilene kadar mevcut bağlantı akışını korur.
  const url = new URL("https://github.com/login/oauth/authorize");
  url.searchParams.set("client_id", CLIENT_ID);
  url.searchParams.set("redirect_uri", CALLBACK_URL);
  url.searchParams.set("state", state);
  return url.toString();
}

export async function completeOAuth(code, state, expectedUserId) {
  if (!isConfigured()) throw new GitHubError("GITHUB_NOT_CONFIGURED");
  if (!code || !state) throw new GitHubError("GITHUB_OAUTH_FAILED");
  const key = `github:oauth:${state}`;
  const userId = await redisClient.sendCommand(["GETDEL", key]);
  if (!userId || !expectedUserId || String(userId) !== String(expectedUserId)) {
    throw new GitHubError("GITHUB_STATE_INVALID");
  }
  const tokens = await exchange({ code, redirect_uri: CALLBACK_URL });
  const account = await gh(userId, "/user", tokens.access_token);
  await saveConnection(userId, tokens, account);
  invalidateRepositories(userId); // yeni bağlantı/kurulum değişikliği hemen görünsün
  return userId;
}

async function validToken(userId) {
  const row = await connection(userId);
  if (!row) throw new GitHubError("GITHUB_NOT_CONNECTED");
  let token = decrypt(row.access_token, "github_connections.access_token");
  if (!token) throw new GitHubError("GITHUB_NOT_CONNECTED");
  const expires = row.access_token_expires_at ? new Date(row.access_token_expires_at).getTime() : null;
  if (!expires || expires > Date.now() + 60_000) return { token, row };

  const refreshToken = decrypt(row.refresh_token, "github_connections.refresh_token");
  if (!refreshToken) throw new GitHubError("GITHUB_RECONNECT_REQUIRED");
  const tokens = await exchange({ grant_type: "refresh_token", refresh_token: refreshToken });
  const account = { id: row.github_user_id, login: row.github_login };
  await saveConnection(userId, tokens, account);
  token = tokens.access_token;
  return { token, row: await connection(userId) };
}

export async function status(userId) {
  const row = await connection(userId);
  return {
    configured: isConfigured(),
    connected: Boolean(row),
    login: row?.github_login ?? null,
    installUrl: installUrl(),
  };
}

const MIN_REFRESH_MS = 15_000;
const REPO_CACHE_MAX_USERS = 2000;
const repoCache = new Map(); // userId -> { value, expires, loadedAt }
const repoInflight = new Map(); // userId -> Promise (aynı anda tek listeleme)
const repoGeneration = new Map(); // userId -> iptal sayacı (yarım kalmış yüklemenin yazmasını engeller)
let generationCounter = 0;
const copyRepositories = (list) => list.map((repo) => ({ ...repo }));

/** Bağlantı/kurulum değiştiğinde ya da yetki hatasında kullanıcının önbelleğini siler. */
export function invalidateRepositories(userId) {
  const key = String(userId);
  repoCache.delete(key);
  repoInflight.delete(key);
  if (repoGeneration.size >= REPO_CACHE_MAX_USERS * 2) repoGeneration.delete(repoGeneration.keys().next().value);
  generationCounter += 1; // genel artan sayaç: silinen kayıt eski bir değere geri dönemez
  repoGeneration.set(key, generationCounter);
  forgetGitHubScope(userScope(userId));
}

async function fetchRepositories(userId) {
  const { token } = await validToken(userId);
  const installations = [];
  for (let page = 1; page <= 10; page += 1) {
    const installationResult = await gh(
      userId,
      `/user/installations?per_page=100&page=${page}`,
      token,
    );
    const batch = installationResult.installations ?? [];
    installations.push(...batch);
    if (batch.length < 100) break;
    if (page === 10) throw new GitHubError("GITHUB_RESULT_LIMIT");
  }
  const groups = await Promise.all(installations.map(async (installation) => {
    const repositories = [];
    for (let page = 1; page <= 10; page += 1) {
      const result = await gh(
        userId,
        `/user/installations/${installation.id}/repositories?per_page=100&page=${page}`,
        token,
      );
      const batch = result.repositories ?? [];
      repositories.push(...batch.map((repo) => ({
        id: repo.id,
        installationId: installation.id,
        fullName: repo.full_name,
        htmlUrl: repo.html_url,
        private: repo.private,
        defaultBranch: repo.default_branch,
        owner: repo.owner?.login,
      })));
      if (batch.length < 100) break;
      if (page === 10) throw new GitHubError("GITHUB_RESULT_LIMIT");
    }
    return repositories;
  }));
  return groups.flat().sort((a, b) => a.fullName.localeCompare(b.fullName));
}

/**
 * Yetkili depo listesi KULLANICI BAŞINA kısa süre (varsayılan 120 sn) önbelleğe alınır;
 * eşzamanlı çağıranlar tek listelemeyi paylaşır. İptal/yetki kaybı en geç TTL içinde
 * etkili olur; bağlantı kesme, yeniden bağlanma ve 401 hemen önbelleği siler.
 */
export async function listRepositories(userId, { fresh = false } = {}) {
  const key = String(userId);
  const hit = repoCache.get(key);
  if (!fresh && hit && hit.expires > Date.now()) return copyRepositories(hit.value);
  // `fresh` önbelleği atlar ama sürmekte olan taramaya katılır: eşzamanlı çağrılar tek tarama paylaşır.
  let flight = repoInflight.get(key);
  if (!flight) {
    const generation = repoGeneration.get(key) ?? 0;
    const load = (async () => {
      try {
        const value = await fetchRepositories(userId);
        if ((repoGeneration.get(key) ?? 0) === generation) {
          if (repoCache.size >= REPO_CACHE_MAX_USERS) repoCache.delete(repoCache.keys().next().value);
          const loadedAt = Date.now();
          repoCache.set(key, { value, loadedAt, expires: loadedAt + githubRuntimeConfig().repoCacheTtlSeconds * 1000 });
        }
        return value;
      } catch (error) {
        if (error instanceof GitHubError && ["GITHUB_RECONNECT_REQUIRED", "GITHUB_NOT_CONNECTED"].includes(error.code)) {
          invalidateRepositories(userId);
        }
        throw error;
      } finally {
        if (repoInflight.get(key) === load) repoInflight.delete(key);
      }
    })();
    flight = load;
    repoInflight.set(key, load);
  }
  return copyRepositories(await flight);
}

export async function assertRepositoryAccess(userId, repoUrl) {
  let repo = findAuthorizedRepository(await listRepositories(userId), repoUrl);
  const loadedAt = repoCache.get(String(userId))?.loadedAt ?? 0;
  // Depo yeni eklenmiş olabilir: önbellek 15 sn'den eskiyse bir kez tazele (kullanıcı başına sınırlı).
  if (!repo && Date.now() - loadedAt >= MIN_REFRESH_MS) {
    repo = findAuthorizedRepository(await listRepositories(userId, { fresh: true }), repoUrl);
  }
  if (!repo) {
    throw new GitHubError(
      "GITHUB_REPO_FORBIDDEN",
      "Bu depo bağlı GitHub hesabınızın yetkili olduğu kurulumlarda bulunmuyor",
    );
  }
  return repo;
}

/** Bağlı hesap varsa belirteci, yoksa null döndürür (herkese açık depolarda hız sınırını yükseltmek için). */
async function optionalToken(userId) {
  try {
    return (await validToken(userId)).token;
  } catch (error) {
    if (!(error instanceof GitHubError)) throw error;
    return null;
  }
}

/** Read only package.json for a repository the caller can deploy. */
export async function readPackageManifest(userId, repoUrl, branch, publicRepository = false) {
  let repository;
  let token = null;
  if (publicRepository) {
    token = await optionalToken(userId);
    repository = await assertPublicRepositoryResilient(userId, repoUrl, token);
  } else {
    ({ token } = await validToken(userId));
    repository = await assertRepositoryAccess(userId, repoUrl);
  }
  const path = String(repository.full_name || repository.fullName || "").split("/").map(encodeURIComponent).join("/");
  if (!path) throw new GitHubError("GITHUB_REPO_FORBIDDEN");
  let file;
  try {
    file = await gh(userId, `/repos/${path}/contents/package.json?ref=${encodeURIComponent(String(branch || repository.default_branch || "main"))}`, token, { notFoundCode: "GITHUB_FILE_NOT_FOUND" });
  } catch (error) {
    if (error instanceof GitHubError && error.code === "GITHUB_FILE_NOT_FOUND") return null;
    throw error;
  }
  const encoded = String(file?.content || "").replace(/\s/g, "");
  if (file?.encoding !== "base64" || encoded.length > 180_000) return null;
  try { return JSON.parse(Buffer.from(encoded, "base64").toString("utf8")); }
  catch { throw new GitHubError("GITHUB_MANIFEST_INVALID", "package.json geçerli JSON değil"); }
}

/**
 * Bounded root listing + single-file reads (raw contents payloads; decoded in repository-inspection.js) for deployment detection. Authorization is identical to
 * readPackageManifest; the returned reader only ever requests regular files in the repository root.
 */
export async function readRepositoryRoot(userId, repoUrl, branch, publicRepository = false) {
  let repository;
  let token = null;
  if (publicRepository) {
    token = await optionalToken(userId);
    repository = await assertPublicRepositoryResilient(userId, repoUrl, token);
  } else {
    ({ token } = await validToken(userId));
    repository = await assertRepositoryAccess(userId, repoUrl);
  }
  const path = String(repository.full_name || repository.fullName || "").split("/").map(encodeURIComponent).join("/");
  if (!path) throw new GitHubError("GITHUB_REPO_FORBIDDEN");
  const ref = encodeURIComponent(String(branch || repository.default_branch || "main"));
  const optional = async (suffix) => {
    try { return await gh(userId, `/repos/${path}/contents${suffix}?ref=${ref}`, token, { notFoundCode: "GITHUB_FILE_NOT_FOUND" }); }
    catch (error) {
      if (error instanceof GitHubError && error.code === "GITHUB_FILE_NOT_FOUND") return null;
      throw error;
    }
  };
  const listing = await optional("");
  const entries = (Array.isArray(listing) ? listing : []).slice(0, 1000)
    .map((item) => ({ name: String(item?.name ?? ""), type: String(item?.type ?? ""), size: item?.size }));
  const readFile = async (name) => {
    const file = await optional(`/${encodeURIComponent(name)}`);
    return Array.isArray(file) || file?.type !== "file" ? null : file;
  };
  return { entries, readFile };
}

/** Bağlı GitHub deposunun dal geçmişindeki son commit'leri döndürür. */
export async function listRepositoryCommits(userId, repoUrl, branch, limit = 50) {
  const { token } = await validToken(userId);
  const repo = await assertRepositoryAccess(userId, repoUrl);
  const repoPath = repo.fullName.split("/").map(encodeURIComponent).join("/");
  const query = new URLSearchParams({
    sha: String(branch || repo.defaultBranch || "main"),
    per_page: String(Math.min(100, Math.max(1, Number(limit) || 50))),
  });
  const payload = await gh(
    userId,
    `/repos/${repoPath}/commits?${query}`,
    token,
  );
  return (Array.isArray(payload) ? payload : []).map(toCommit).filter((entry) => entry.sha);
}

/**
 * Herkese açık GitHub deposunun commit'leri. Kullanıcının bağlı GitHub hesabı
 * varsa yalnız hız sınırı için (5000/saat) kullanılır; yoksa anonim (60/saat).
 */
export async function listPublicRepositoryCommits(userId, repoUrl, branch, limit = 50) {
  let token = null;
  try {
    ({ token } = await validToken(userId));
  } catch (error) {
    if (!(error instanceof GitHubError)) throw error;
  }
  return publicRepositoryCommits(repoUrl, branch, limit, token, token ? { scope: userScope(userId) } : {});
}

/** Bağlı GitHub deposundaki dalları native seçim alanı için listeler. */
export async function listRepositoryBranches(userId, repoUrl, publicRepository = false) {
  const token = publicRepository ? await optionalToken(userId) : (await validToken(userId)).token;
  if (publicRepository && !token) return publicBranchesViaGit(repoUrl);
  const rest = () => listBranchesRest(userId, repoUrl, publicRepository, token);
  return publicRepository ? restOrGit(rest, () => publicBranchesViaGit(repoUrl)) : rest();
}

async function listBranchesRest(userId, repoUrl, publicRepository, token) {
  const repo = publicRepository
    ? await assertPublicRepositoryResilient(userId, repoUrl, token)
    : await assertRepositoryAccess(userId, repoUrl);
  const repoPath = (repo.fullName || repo.full_name).split("/").map(encodeURIComponent).join("/");
  const branches = [];
  for (let page = 1; page <= 10; page += 1) {
    const payload = await gh(userId, `/repos/${repoPath}/branches?per_page=100&page=${page}`, token);
    const batch = Array.isArray(payload) ? payload : [];
    branches.push(...batch.map((entry) => String(entry?.name || "")).filter(Boolean));
    if (batch.length < 100) break;
    if (page === 10) throw new GitHubError("GITHUB_RESULT_LIMIT");
  }
  return branches;
}

/** Kısa SHA'yı sağlayıcıda doğrular ve dağıtım için tam SHA'ya çözer. */
export async function repositoryCommit(userId, repoUrl, ref) {
  const { token } = await validToken(userId);
  const repo = await assertRepositoryAccess(userId, repoUrl);
  const repoPath = repo.fullName.split("/").map(encodeURIComponent).join("/");
  const payload = await gh(
    userId,
    `/repos/${repoPath}/commits/${encodeURIComponent(ref)}`,
    token,
  );
  return toCommit(payload);
}

/**
 * SHA'nın yapılandırılmış dalın geçmişinde olduğunu doğrular. GitHub depoları fork'larla nesne
 * deposunu paylaştığı için `/commits/{sha}` yalnız fork'ta bulunan SHA'yı da döndürür; compare
 * `behind` (SHA dalın atasıdır) ya da `identical` dışında her şey reddedilir.
 */
export async function commitReachableFromBranch(userId, repoUrl, sha, branch) {
  const { token } = await validToken(userId);
  const repo = await assertRepositoryAccess(userId, repoUrl);
  const repoPath = repo.fullName.split("/").map(encodeURIComponent).join("/");
  try {
    const payload = await gh(
      userId,
      `/repos/${repoPath}/compare/${encodeURIComponent(sha)}...${encodeURIComponent(String(branch || "main"))}?per_page=1`,
      token,
    );
    return ["behind", "identical"].includes(payload?.status);
  } catch (error) {
    if (error instanceof GitHubError && error.status === 404) return false;
    throw error;
  }
}

/** Otomatik deploy uzlaştırıcısı (arka plan payı) için dalın güncel commit'ini tek API çağrısıyla okur. */
export function branchHeadCommit(userId, repoUrl, branch) {
  return runInBackground(async () => {
    const repository = await assertRepositoryAccess(userId, repoUrl);
    const { token } = await validToken(userId);
    const repoPath = repository.fullName.split("/").map(encodeURIComponent).join("/");
    const payload = await gh(
      userId,
      `/repos/${repoPath}/commits/${encodeURIComponent(String(branch || "main"))}`,
      token,
    );
    return toCommit(payload);
  });
}

async function revokeAuthorization(accessToken) {
  const request = grantRevocationRequest(CLIENT_ID, CLIENT_SECRET, accessToken);
  let response;
  try {
    response = await fetch(request.url, request.options);
  } catch (error) {
    throw new GitHubError("GITHUB_UNAVAILABLE", error.message);
  }

  // 404, GitHub tarafında grant/token zaten kaldırılmışsa idempotent başarıdır.
  if (response.status === 204 || response.status === 404) return;
  const payload = await response.json().catch(() => ({}));
  throw new GitHubError(
    "GITHUB_UNAVAILABLE",
    payload.message || `GitHub authorization revoke HTTP ${response.status}`,
  );
}

export async function disconnect(userId) {
  invalidateRepositories(userId);
  const row = await connection(userId);
  if (!row) return;
  const accessToken = decrypt(row.access_token, "github_connections.access_token");
  if (accessToken) await revokeAuthorization(accessToken);
  // OAuth yetkisi kaldırıldıktan sonra eski GitHub App installation'ı başka
  // bir müşterinin otomatik dağıtım kaynağı gibi kullanılmasın.
  await withUser(userId, (tx) => tx`
    UPDATE deployments
    SET auto_deploy = FALSE, updated_at = NOW()
    WHERE source_provider = 'GITHUB'
  `);
  await withUser(userId, (tx) => tx`DELETE FROM github_connections`);
  invalidateRepositories(userId);
}

/** Motor çalışma zamanı için kısa ömürlü okuma belirteci (yenilemeyi validToken yapar); yalnız git klonu için, kalıcı yazılmaz. */
export async function readToken(userId) {
  return (await validToken(userId)).token;
}
