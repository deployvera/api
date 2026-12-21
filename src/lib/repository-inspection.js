import { decodeContentPayload, detectDeployment, gatherDetectionInputs } from "./repository-detection.js";

export function startupAdvice(manifest) {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    return { manifestFound: false, packageName: null, startScript: null, suggestedStartCommand: null, warning: "manifest_missing" };
  }
  const scripts = manifest.scripts && typeof manifest.scripts === "object" ? manifest.scripts : {};
  const startScript = typeof scripts.start === "string" ? scripts.start.trim().slice(0, 500) : "";
  const developmentOnly = !startScript && typeof scripts.dev === "string";
  const devStart = /\b(?:dev|development|watch|vite\s+--host)\b/i.test(startScript);
  return {
    manifestFound: true,
    packageName: typeof manifest.name === "string" ? manifest.name.slice(0, 120) : null,
    startScript: startScript || null,
    suggestedStartCommand: startScript && !devStart ? "npm run start" : null,
    warning: !startScript ? (developmentOnly ? "development_only" : "missing_start") : devStart ? "development_start" : null,
  };
}

export async function repositoryBranches(userId, { repoUrl, source = "public" }) {
  if (source === "zip") return ["main"];
  const url = new URL(String(repoUrl || ""));
  if (source === "github" || (source === "public" && url.hostname === "github.com")) {
    const github = await import("./github.js");
    return github.listRepositoryBranches(userId, url.toString(), source === "public");
  }
  if (source === "gitlab" || (source === "public" && url.hostname === "gitlab.com")) {
    const gitlab = await import("./gitlab.js");
    const repo = source === "public" ? await gitlab.assertPublicRepository(url.toString()) : await gitlab.assertRepositoryAccess(userId, url.toString());
    return gitlab.listRepositoryBranches(userId, repo.id, source === "public");
  }
  if (source === "public" && url.hostname === "codeberg.org") {
    const codeberg = await import("./codeberg.js");
    return codeberg.listRepositoryBranches(userId, url.toString(), true);
  }
  if (source === "gitea") {
    const gitea = await import("./gitea-oauth.js");
    const repo = await gitea.assertRepositoryAccess(userId, url.toString());
    return gitea.listRepositoryBranches(userId, repo.id);
  }
  // Internal: GitHub/GitLab dışındaki herkese açık depolar `git ls-remote` ile okunur (kimlik bilgisi yok).
  if (source === "public" && process.env.INTERNAL_MODE === "true") {
    const { lsRemotePublic } = await import("./public-git.js");
    const { repositoryCloneUrl } = await import("./repository-url.js");
    return (await lsRemotePublic(repositoryCloneUrl(url.toString()))).branches;
  }
  return [];
}

const UNAVAILABLE = { manifestFound: false, packageName: null, startScript: null, suggestedStartCommand: null, warning: "unavailable", detection: null };

/** Bounded root listing + composer.json/Dockerfile/python version reads; any failure yields null (never breaks the inspection). */
export async function detectRepositoryDeployment(provider, userId, url, ref, publicRepository, manifest) {
  try {
    const { entries, readFile } = await provider.readRepositoryRoot(userId, url, ref, publicRepository);
    const readText = async (name, maxEncoded) => decodeContentPayload(await readFile(name), maxEncoded);
    const inputs = await gatherDetectionInputs({ entries, readText });
    return detectDeployment({ entries, manifest, ...inputs });
  } catch { return null; }
}

async function providerFor(url, source) {
  const host = url.hostname.toLowerCase();
  if (source === "zip") return { provider: await import("./zip-upload.js"), publicRepository: false };
  if (source === "github" || (source === "public" && host === "github.com")) return { provider: await import("./github.js"), publicRepository: source === "public" };
  if (source === "gitlab" || (source === "public" && host === "gitlab.com")) return { provider: await import("./gitlab.js"), publicRepository: source === "public" };
  if (source === "public" && host === "codeberg.org") return { provider: await import("./codeberg.js"), publicRepository: true };
  if (source === "gitea") return { provider: await import("./gitea-oauth.js"), publicRepository: false };
  return null;
}

/** Inspect a bounded package.json (plus root-level deployment hints) only after provider-level repository authorization. */
export async function inspectRepository(userId, { repoUrl, source = "public", branch = "main" }) {
  let url;
  try { url = new URL(String(repoUrl || "")); } catch { return { ...UNAVAILABLE }; }
  const ref = String(branch || "main").trim().slice(0, 200);
  const resolved = await providerFor(url, source);
  if (!resolved) return { ...UNAVAILABLE };
  const { provider, publicRepository } = resolved;
  let manifest;
  try { manifest = await provider.readPackageManifest(userId, url.toString(), ref, publicRepository); }
  catch (error) {
    // Anonim REST kotası doluyken inceleme isteğe bağlıdır; dağıtımı engellemesin.
    if (publicRepository && error?.code === "GITHUB_RATE_LIMITED") return { ...UNAVAILABLE };
    throw error;
  }
  const detection = await detectRepositoryDeployment(provider, userId, url.toString(), ref, publicRepository, manifest);
  return { ...startupAdvice(manifest), detection };
}

/**
 * Build preflight inputs: the same bounded reads as inspectRepository, plus the Dockerfile text
 * (kept in memory only, never returned to clients). Errors propagate; the caller fails open.
 */
export async function collectPreflightInputs(userId, { repoUrl, source = "public", branch = "main" }) {
  const url = new URL(String(repoUrl || ""));
  const ref = String(branch || "main").trim().slice(0, 200);
  const resolved = await providerFor(url, source);
  if (!resolved) return null;
  const { provider, publicRepository } = resolved;
  const manifest = await provider.readPackageManifest(userId, url.toString(), ref, publicRepository);
  const { entries, readFile } = await provider.readRepositoryRoot(userId, url.toString(), ref, publicRepository);
  const readText = async (name, maxEncoded) => decodeContentPayload(await readFile(name), maxEncoded);
  const inputs = await gatherDetectionInputs({ entries, readText });
  const detection = detectDeployment({ entries, manifest, ...inputs });
  // .dockerignore: yalnız Dockerfile varsa ve <=8KB normal dosyaysa okunur (COPY dışlama denetimi için).
  const ignoreEntry = Array.isArray(entries) ? entries.find((entry) => entry?.name === ".dockerignore" && (entry.type ?? "file") === "file") : null;
  const dockerignoreText = inputs.dockerfileText && ignoreEntry && (ignoreEntry.size == null || ignoreEntry.size <= 8_192)
    ? await readText(".dockerignore", 11_000).catch(() => null)
    : null;
  return {
    manifest: manifest && typeof manifest === "object" && !Array.isArray(manifest) ? manifest : null,
    detection,
    dockerfileText: inputs.dockerfileText,
    requirementsText: typeof inputs.requirementsText === "string" ? inputs.requirementsText : null,
    dockerignoreText: typeof dockerignoreText === "string" && Buffer.byteLength(dockerignoreText) <= 8_192 ? dockerignoreText : null,
  };
}
