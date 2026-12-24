import { validateCompose, composeErrorDetails, COMPOSE_LIMITS } from "./compose-validator.js";
import { decodeContentPayload } from "./repository-detection.js";

/**
 * Compose dağıtımı için sunucu tarafı kapı. Coolify depoyu kendisi klonlar;
 * dosyanın içeriğini biz görmeden çalıştırırsa doğrulayıcı anlamsız kalır.
 * Bu yüzden HER deploy'dan önce (ilk oluşturma, elle, webhook, yeniden
 * başlatma, geri alma) dosya sağlayıcı API'sinden okunur, doğrulanır ve
 * doğrulanan commit Coolify'a sabitlenir (aksi halde doğrulama ile klonlama
 * arasında yapılan bir push kötü niyetli dosyayı geçirebilirdi).
 */

export class ComposeRejectedError extends Error {
  constructor(code, issues = []) {
    super(code);
    this.name = "ComposeRejectedError";
    this.code = code;
    this.issues = issues;
  }
}

/** Özellik bayrağı: varsayılan AÇIK; yalnız açık "false"/"0"/"off"/"no" kapatır. */
export function composeDeploymentsEnabled(env = process.env) {
  return !/^(?:false|0|off|no)$/i.test(String(env.COMPOSE_DEPLOYMENTS_ENABLED ?? "").trim());
}

const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}\.ya?ml$/;
export const DEFAULT_COMPOSE_LOCATION = "/docker-compose.yaml";

/** "/docker-compose.yml" -> "docker-compose.yml"; yalnız depo kökündeki .yml/.yaml dosyaları. */
export function composeFileFromLocation(location) {
  if (location === undefined || location === null || location === "") return "docker-compose.yaml";
  if (typeof location !== "string") return null;
  const name = location.trim().replace(/^\/+/, "");
  return FILE_NAME.test(name) ? name : null;
}

export function composeLocationFor(name) {
  return `/${name}`;
}

// Base64 gövdenin üst sınırı: 100 KB metin ≈ 137 KB kodlu.
const MAX_ENCODED = Math.ceil((COMPOSE_LIMITS.maxBytes * 4) / 3) + 64;

/** Sağlayıcıya özgü okuma işlevleri (dinamik import: DB/Redis gerektiren modüller yalnız burada yüklenir). */
export async function defaultSourceReader({ userId, sourceProvider, repoUrl, branch }) {
  const provider = String(sourceProvider || "PUBLIC").toUpperCase();
  const host = (() => { try { return new URL(repoUrl).hostname.toLowerCase(); } catch { return ""; } })();
  if (provider === "GITHUB" || (provider === "PUBLIC" && host === "github.com")) {
    const github = await import("./github.js");
    const isPublic = provider === "PUBLIC";
    return {
      headSha: async () => (isPublic
        ? (await github.listPublicRepositoryCommits(userId, repoUrl, branch, 1))[0]?.sha
        : (await github.listRepositoryCommits(userId, repoUrl, branch, 1))[0]?.sha),
      readFile: async (name, ref) => (await github.readRepositoryRoot(userId, repoUrl, ref, isPublic)).readFile(name),
    };
  }
  if (provider === "GITLAB") {
    const gitlab = await import("./gitlab.js");
    return {
      headSha: async () => {
        const repo = await gitlab.assertRepositoryAccess(userId, repoUrl);
        return (await gitlab.listRepositoryCommits(userId, repo.id, branch, 1))[0]?.sha;
      },
      readFile: async (name, ref) => (await gitlab.readRepositoryRoot(userId, repoUrl, ref, false)).readFile(name),
    };
  }
  if (provider === "GITEA") {
    const gitea = await import("./gitea-oauth.js");
    return {
      headSha: async () => {
        const repo = await gitea.assertRepositoryAccess(userId, repoUrl);
        return (await gitea.listRepositoryCommits(userId, repo.id, branch, 1))[0]?.sha;
      },
      readFile: async (name, ref) => (await gitea.readRepositoryRoot(userId, repoUrl, ref)).readFile(name),
    };
  }
  return null; // herkese açık GitLab, kurum içi klon URL'i, connector: desteklenmiyor
}

const reject = (code, extra = {}) => new ComposeRejectedError(code, [{ severity: "blocker", code, ...extra }]);

/**
 * Deposu okuyup doğrular. `ref` verilmezse dalın güncel commit'i çözülür.
 * @returns {{ sha: string, validation: object, file: string }}
 */
export async function validateComposeSource(context, { composeFile, readerFor = defaultSourceReader, limits } = {}) {
  const file = composeFileFromLocation(composeFile);
  if (!file) throw reject("compose_location");
  const reader = await readerFor(context);
  if (!reader) throw reject("compose_source_unsupported");
  let sha;
  let payload;
  try {
    sha = await reader.headSha();
    if (typeof sha !== "string" || !/^[0-9a-f]{7,64}$/i.test(sha)) throw reject("compose_unreadable");
    payload = await reader.readFile(file, sha);
  } catch (error) {
    if (error instanceof ComposeRejectedError) throw error;
    throw reject("compose_unreadable");
  }
  if (!payload) throw reject("compose_missing", { params: { file } });
  const text = decodeContentPayload(payload, MAX_ENCODED);
  if (text === null) throw reject("too_large", { params: { maxBytes: COMPOSE_LIMITS.maxBytes } });
  const validation = validateCompose(text, { limits });
  if (!validation.ok) throw new ComposeRejectedError("COMPOSE_INVALID", composeErrorDetails(validation));
  return { sha, validation, file };
}

/**
 * Var olan bir uygulama için deploy öncesi kapı.
 * - `application`: Coolify kaydı (build_pack, base_directory, docker_compose_location).
 * - Bayrak kapalıyken eski (yönetici elle kurduğu) Compose uygulamaları ENGELLENMEZ;
 *   doğrulama yalnız günlüğe uyarı yazar. Bayrak açıkken ihlal deploy'u durdurur.
 * @returns {{ skipped: boolean, sha?: string }}
 */
export async function assertComposeDeployable({ userId, deployment, application, pinCommit, readerFor, enforce = composeDeploymentsEnabled(), warn = console.warn, limits }) {
  if (application?.build_pack !== "dockercompose") return { skipped: true };
  try {
    const base = String(application.base_directory ?? "/").trim();
    if (base !== "" && base !== "/") throw reject("compose_location");
    const result = await validateComposeSource(
      { userId, sourceProvider: deployment?.source_provider, repoUrl: deployment?.repo_url, branch: application.git_branch || deployment?.branch },
      { composeFile: application.docker_compose_location, readerFor, limits },
    );
    // Yalnız zorlama modunda sabitle: eski (elle kurulmuş) uygulamaların mevcut sabitlemesi ezilmesin.
    if (enforce) await pinCommit(result.sha);
    return { skipped: !enforce, sha: result.sha };
  } catch (error) {
    if (!(error instanceof ComposeRejectedError)) throw error;
    if (enforce) throw error;
    warn(`[compose-guard] uygulama ${String(application.uuid ?? "?").slice(0, 8)} doğrulamayı geçemedi (bayrak kapalı, engellenmedi): ${error.issues.map((i) => i.code).join(",")}`);
    return { skipped: true };
  }
}
