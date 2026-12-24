/**
 * Örnek Workspace: herkese açık (kimlik doğrulamasız) herhangi bir http(s) Git deposu.
 *
 * Üretim ürünü Coolify çalışanını SSRF aracına çevirmemek için yalnız GitHub/GitLab/Gitea adreslerini kabul eder.
 * Kurum içi kurulumda iç sunucular (ör. 192.168.10.7) meşru kaynaktır; burada yalnız kendi API sürecimizi,
 * metadata uçlarını ve protokol kaçışlarını engelleriz. Depo erişimi `git ls-remote` ile (zaman aşımlı) doğrulanır.
 */
import { execFile } from "node:child_process";
import os from "node:os";

export class PublicGitError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "PublicGitError";
    this.code = code;
  }
}

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_OUTPUT_BYTES = 1_000_000;
const MAX_BRANCHES = 200;

/** API sürecinin kendisine ve bulut metadata uçlarına giden adresler hiçbir kurulumda depo olamaz. */
export function blockedHost(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host === "::1" || host === "::" || host.startsWith("fe80:")) return true;
  if (/^127\./.test(host) || host === "0.0.0.0" || /^169\.254\./.test(host)) return true;
  return false;
}

/** `http(s)://host[:port]/namespace/repo[.git]` -> kanonik adres (kimlik bilgisi, sorgu, parça yok). */
export function parsePublicGitUrl(input) {
  const value = String(input || "").trim();
  if (!value) throw new PublicGitError("REPO_REQUIRED", "Depo adresi gerekli");
  let url;
  try { url = new URL(value); } catch { throw new PublicGitError("REPO_INVALID", "Depo adresi geçerli bir URL değil"); }
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new PublicGitError("REPO_INVALID", "Depo adresi http:// veya https:// ile başlamalı");
  }
  if (url.username || url.password) throw new PublicGitError("REPO_INVALID", "Depo adresinde kimlik bilgisi taşınamaz");
  if (url.search || url.hash) throw new PublicGitError("REPO_INVALID", "Depo adresi sorgu veya parça içeremez");
  if (blockedHost(url.hostname)) throw new PublicGitError("PUBLIC_GIT_HOST_FORBIDDEN", "Bu adres depo olarak kullanılamaz");
  const segments = url.pathname.replace(/^\/+|\/+$/g, "").split("/");
  if (segments.length < 2 || segments.some((segment) => !/^[a-z0-9_.~-]+$/i.test(segment) || segment === "." || segment === "..")) {
    throw new PublicGitError("REPO_INVALID", "Depo adresi namespace/repository biçiminde olmalı");
  }
  const path = segments.join("/").replace(/\.git$/i, "");
  return `${url.origin}/${path}`;
}

function runGit(args, { timeoutMs, runner = execFile }) {
  return new Promise((resolve, reject) => {
    runner("git", args, {
      timeout: timeoutMs,
      killSignal: "SIGKILL",
      maxBuffer: MAX_OUTPUT_BYTES,
      windowsHide: true,
      env: {
        PATH: process.env.PATH,
        HOME: os.tmpdir(),
        LANG: "C",
        GIT_TERMINAL_PROMPT: "0",
        GIT_ASKPASS: "true",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
      },
    }, (error, stdout, stderr) => {
      if (!error) return resolve(String(stdout || ""));
      if (error.killed || error.signal === "SIGKILL" || error.code === "ETIMEDOUT") {
        return reject(new PublicGitError("PUBLIC_GIT_TIMEOUT", "Depo sunucusu zamanında yanıt vermedi"));
      }
      if (error.code === "ENOENT") return reject(new PublicGitError("PUBLIC_GIT_UNREACHABLE", "Git bu sunucuda kullanılamıyor"));
      const text = String(stderr || error.message || "");
      if (/terminal prompts disabled|could not read Username|Authentication failed|HTTP Basic: Access denied|returned error: (?:401|403)/i.test(text)) {
        return reject(new PublicGitError("PUBLIC_GIT_AUTH_REQUIRED", "Depo herkese açık değil; kimlik doğrulama gerekiyor"));
      }
      return reject(new PublicGitError("PUBLIC_GIT_UNREACHABLE", "Depoya ulaşılamadı veya depo bulunamadı"));
    });
  });
}

/**
 * `git ls-remote --symref <url> HEAD refs/heads/*` çıktısı: dallar ve varsayılan dal.
 * Yalnız http/https protokolüne izin verilir; kimlik bilgisi sorulmaz, yardımcı yoktur.
 */
export function parseLsRemote(output) {
  const branches = [];
  let defaultBranch = null;
  for (const line of String(output || "").split("\n")) {
    const symref = line.match(/^ref:\s+refs\/heads\/(\S+)\s+HEAD$/);
    if (symref) { defaultBranch = symref[1]; continue; }
    const head = line.match(/^[0-9a-f]{40,64}\s+refs\/heads\/(\S+)$/);
    if (head) branches.push(head[1]);
  }
  return { branches: branches.slice(0, MAX_BRANCHES), defaultBranch };
}

export async function lsRemotePublic(url, { branch, timeoutMs = DEFAULT_TIMEOUT_MS, runner } = {}) {
  const output = await runGit([
    "-c", "credential.helper=",
    "-c", "protocol.allow=never",
    "-c", "protocol.http.allow=always",
    "-c", "protocol.https.allow=always",
    "-c", "http.followRedirects=initial",
    "ls-remote", "--symref", "--", url, "HEAD", "refs/heads/*",
  ], { timeoutMs, runner });
  const result = parseLsRemote(output);
  if (!result.branches.length) throw new PublicGitError("PUBLIC_GIT_UNREACHABLE", "Depoda hiç dal bulunamadı");
  if (branch && !result.branches.includes(branch)) {
    throw new PublicGitError("PUBLIC_GIT_BRANCH_NOT_FOUND", "Belirtilen dal depoda bulunamadı");
  }
  return result;
}
