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
  if (source === "gitea") {
    const gitea = await import("./gitea-oauth.js");
    const repo = await gitea.assertRepositoryAccess(userId, url.toString());
    return gitea.listRepositoryBranches(userId, repo.id);
  }
  return [];
}

export async function inspectRepository(userId, { repoUrl, source = "public", branch = "main" }) {
  let url;
  const ref = String(branch || "main").trim().slice(0, 200);
  }
}
