/**
 * Herkese açık GitHub depoları için REST yerine git smart HTTP (`git ls-remote`).
 * Anonim REST kotası (IP başına 60/saat) tüm müşteriler arasında paylaşılır ve tükenebilir; smart HTTP bu
 * kotaya tabi değildir. Yalnız https://github.com/<owner>/<repo> kabul edilir, kabuk yoktur, kimlik sorulmaz.
 */
import { execFile } from "node:child_process";
import { GitHubError } from "./github-api.js";
import { normalizeRepositoryUrl } from "./repository-url.js";

const TIMEOUT_MS = 10_000;
const MAX_BUFFER = 2_000_000;
const MAX_CONCURRENT = 2;
const CACHE_TTL_MS = 60_000;
const CACHE_MAX = 500;
const BRANCH_LIMIT = 1000;
const GIT_FLAGS = ["-c", "credential.helper=", "-c", "protocol.allow=never", "-c", "protocol.https.allow=always"];

/** `ref: refs/heads/<x>\tHEAD` satırından varsayılan dal. */
export function parseSymrefHead(output) {
  for (const line of String(output || "").split("\n")) {
    const match = line.match(/^ref:\s+refs\/heads\/(\S+)\s+HEAD$/);
    if (match) return match[1];
  }
  return null;
}

/** `<sha>\trefs/heads/<name>` satırlarından dal adları; 1000 üstü GITHUB_RESULT_LIMIT. */
export function parseHeads(output) {
  const names = [];
  for (const line of String(output || "").split("\n")) {
    const match = line.match(/^[0-9a-f]{40,64}\s+refs\/heads\/(\S+)$/);
    if (match) names.push(match[1]);
  }
  if (names.length > BRANCH_LIMIT) throw new GitHubError("GITHUB_RESULT_LIMIT");
  return names;
}

/** Doğrulanmış https://github.com/<owner>/<repo> adresi; aksi halde GITHUB_REPO_FORBIDDEN. */
export function validatedGithubRepo(repoUrl) {
  let canonical;
  try { canonical = normalizeRepositoryUrl(repoUrl); } catch { canonical = null; }
  const match = canonical?.match(/^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/);
  if (!match || match[1].startsWith("-") || match[2].startsWith("-")) {
    throw new GitHubError("GITHUB_REPO_FORBIDDEN", "Geçersiz GitHub depo adresi");
  }
  return { owner: match[1], repo: match[2], url: canonical };
}

let active = 0;
const waiting = [];
const acquire = () => (active < MAX_CONCURRENT ? (active += 1, Promise.resolve()) : new Promise((resolve) => waiting.push(resolve)));
const release = () => { const next = waiting.shift(); if (next) next(); else active -= 1; };

function runGit(args, runner) {
  return new Promise((resolve, reject) => {
    runner("git", [...GIT_FLAGS, ...args], {
      timeout: TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: MAX_BUFFER, windowsHide: true,
      env: { PATH: process.env.PATH, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "/bin/false" },
    }, (error, stdout) => {
      if (!error) return resolve(String(stdout || ""));
      // stderr istemciye sızmaz; yalnız mevcut hata kodları döner.
      if (error.killed || error.signal === "SIGKILL" || error.code === "ENOENT" || error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
        return reject(new GitHubError("GITHUB_UNAVAILABLE", "GitHub depo bilgisi alınamadı"));
      }
      return reject(new GitHubError("GITHUB_REPO_FORBIDDEN", "Depo herkese açık değil veya bulunamadı"));
    });
  });
}

async function lsRemote(args, runner) {
  await acquire();
  try { return await runGit(args, runner); } finally { release(); }
}

const cache = new Map();
async function cached(key, load, now) {
  const hit = cache.get(key);
  if (hit && hit.expires > now()) return hit.pending;
  if (cache.size >= CACHE_MAX) cache.clear();
  const pending = load();
  const slot = { pending, expires: now() + CACHE_TTL_MS };
  cache.set(key, slot);
  pending.catch(() => { if (cache.get(key) === slot) cache.delete(key); });
  return pending;
}
export const clearLsRemoteCache = () => cache.clear();

/** Depo REST nesnesine benzer biçim: kimlik bilgisiz ls-remote başarılıysa depo herkese açıktır. */
export function publicRepositoryViaGit(repoUrl, { runner = execFile, now = Date.now } = {}) {
  const { owner, repo, url } = validatedGithubRepo(repoUrl);
  return cached(`repo|${owner}/${repo}`.toLowerCase(), async () => {
    const output = await lsRemote(["ls-remote", "--symref", "--", url, "HEAD"], runner);
    return {
      full_name: `${owner}/${repo}`, fullName: `${owner}/${repo}`, private: false,
      default_branch: parseSymrefHead(output) || "main", defaultBranch: parseSymrefHead(output) || "main",
    };
  }, now).then((value) => ({ ...value }));
}

export function publicBranchesViaGit(repoUrl, { runner = execFile, now = Date.now } = {}) {
  const { owner, repo, url } = validatedGithubRepo(repoUrl);
  return cached(`branches|${owner}/${repo}`.toLowerCase(), async () =>
    parseHeads(await lsRemote(["ls-remote", "--heads", "--", url], runner)), now).then((list) => [...list]);
}

/** REST çağrısı kota nedeniyle (GITHUB_RATE_LIMITED) düşerse git yoluna geç; diğer hatalar aynen yayılır. */
export async function restOrGit(rest, git) {
  try { return await rest(); }
  catch (error) {
    if (error instanceof GitHubError && error.code === "GITHUB_RATE_LIMITED") return git();
    throw error;
  }
}
