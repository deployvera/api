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

    const github = await import("./github.js");
    const gitlab = await import("./gitlab.js");
    const gitea = await import("./gitea-oauth.js");
  }
}
