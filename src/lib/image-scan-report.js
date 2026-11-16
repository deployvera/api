// Trivy JSON raporunu küçük, saklanabilir bir özete indirger. Saf fonksiyonlar; DB/ağ yok.
// Ham rapor (yollar, katman bilgisi, açıklamalar) hiçbir yere yazılmaz.

export const MAX_TOP_FINDINGS = 10;
export const MAX_CVE_IDS = 50;
export const MAX_KEY_DEPENDENCIES = 20;

const SEVERITIES = ["CRITICAL", "HIGH", "MEDIUM", "LOW", "UNKNOWN"];
const SEVERITY_RANK = Object.fromEntries(SEVERITIES.map((name, index) => [name, index]));
const CVE_ID = /^(?:CVE-\d{4}-\d{4,}|GHSA-[a-z0-9-]{14}|[A-Z]{2,6}-\d{4}-\d+)$/i;

// Müşteriyi ele verebilecek kapsamlı (@acme/x) paket adları dışarıda kalır; yalnızca bilinen kapsamlar tutulur.
export const PUBLIC_SCOPES = new Set([
  "angular", "apollo", "aws-sdk", "babel", "emotion", "fastify", "firebase", "graphql-tools", "mui",
  "nestjs", "next", "prisma", "radix-ui", "reduxjs", "sentry", "supabase", "sveltejs", "tanstack",
  "testing-library", "trpc", "types", "typescript-eslint", "vue", "vitejs", "nuxt", "remix-run",
]);
const NPM_NAME = /^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/;

const LANGUAGE_BY_TYPE = {
  npm: "node", yarn: "node", pnpm: "node", "node-pkg": "node", bun: "node", "javascript-pkg": "node",
  pip: "python", pipenv: "python", poetry: "python", uv: "python", "python-pkg": "python",
  composer: "php", "composer-vendor": "php",
  bundler: "ruby", gemspec: "ruby",
  gomod: "go", gobinary: "go",
  jar: "java", pom: "java", gradle: "java", sbt: "java",
  nuget: "dotnet", "dotnet-core": "dotnet", "dotnet-deps": "dotnet",
  cargo: "rust", "rust-binary": "rust",
};

// Framework tespiti: paket adı → [framework, proje türü]. Sıra önceliği belirler.
const FRAMEWORKS = [
  ["next", "next", "fullstack-web"],
  ["nuxt", "nuxt", "fullstack-web"],
  ["@remix-run/react", "remix", "fullstack-web"],
  ["@sveltejs/kit", "sveltekit", "fullstack-web"],
  ["@nestjs/core", "nest", "backend-api"],
  ["fastify", "fastify", "backend-api"],
  ["express", "express", "backend-api"],
  ["koa", "koa", "backend-api"],
  ["vite", "vite", "frontend-spa"],
  ["react-scripts", "cra", "frontend-spa"],
  ["django", "django", "backend-api"],
  ["fastapi", "fastapi", "backend-api"],
  ["flask", "flask", "backend-api"],
  ["laravel/framework", "laravel", "fullstack-web"],
  ["rails", "rails", "fullstack-web"],
];
const NODE_ENV = /^NODE_VERSION=v?(\d+(?:\.\d+){0,2})$/;

const stringOrNull = (value, max = 120) => (typeof value === "string" && value && value.length <= max ? value : null);

/** Paket adı herkese açık bir kayıt defteri adı gibi mi? Kapsamlı adlar yalnız bilinen kapsamlarda. */
export function isSafePackageName(name, excluded = []) {
  const value = String(name || "").toLowerCase();
  if (!NPM_NAME.test(value) || value.length > 80) return false;
  if (excluded.some((entry) => entry && value === String(entry).toLowerCase())) return false;
  if (value.startsWith("@")) return PUBLIC_SCOPES.has(value.slice(1, value.indexOf("/")));
  return true;
}

function languageOf(results) {
  const counts = {};
  for (const result of results) {
    const language = LANGUAGE_BY_TYPE[String(result.Type || "").toLowerCase()];
    if (language && result.Class !== "os-pkgs") counts[language] = (counts[language] ?? 0) + (result.Packages?.length || 1);
  }
  return Object.entries(counts).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}

function packageManagerOf(results) {
  for (const result of results) {
    const type = String(result.Type || "").toLowerCase();
    const target = String(result.Target || "").toLowerCase();
    if (type === "pnpm" || target.endsWith("pnpm-lock.yaml")) return "pnpm";
    if (type === "yarn" || target.endsWith("yarn.lock")) return "yarn";
    if (type === "bun" || target.endsWith("bun.lock")) return "bun";
    if (type === "npm" || target.endsWith("package-lock.json")) return "npm";
    if (["pip", "pipenv", "poetry", "uv", "composer", "bundler", "cargo", "gomod", "nuget", "pom", "gradle"].includes(type)) return type;
  }
  // node_modules içinden okunan imajlarda kilit dosyası görünmez; Node paketi varsa en olası yönetici npm'dir.
  return results.some((result) => String(result.Type).toLowerCase() === "node-pkg") ? "npm" : null;
}

function nodeVersionOf(report) {
  for (const entry of report?.Metadata?.ImageConfig?.config?.Env ?? []) {
    const match = NODE_ENV.exec(String(entry));
    if (match) return match[1];
  }
  return null;
}

// Uygulamanın kendisi (kökteki package.json) ve imaj içi global araçlar (npm, yarn) bağımlılık sayılmaz.
function isImageTooling(filePath) {
  if (typeof filePath !== "string") return false;
  const path = filePath.replace(/^\//, "");
  return path.endsWith("package.json") && !path.includes("node_modules/");
}

function collectPackages(results, excluded) {
  const packages = new Map();
  for (const result of results) {
    if (result.Class === "os-pkgs") continue;
    for (const pkg of result.Packages ?? []) {
      if (!pkg?.Name || !pkg?.Version || !isSafePackageName(pkg.Name, excluded) || isImageTooling(pkg.FilePath)) continue;
      // Kilit dosyası taramasında ilişki bilinir; imaj taramasında yalnızca üst düzey node_modules "muhtemel doğrudan" sayılır.
      const topLevel = typeof pkg.FilePath === "string" && pkg.FilePath.split("node_modules/").length === 2;
      const direct = pkg.Relationship === "direct" ? 0 : pkg.Relationship ? 2 : topLevel ? 0.5 : 1;
      const known = FRAMEWORKS.some(([name]) => name === pkg.Name) ? -1 : 0;
      const prior = packages.get(pkg.Name);
      if (!prior || direct + known < prior.rank) {
        packages.set(pkg.Name, { name: pkg.Name, version: String(pkg.Version).slice(0, 40), rank: direct + known });
      }
    }
  }
  return packages;
}

/**
 * Proje profili: dil, framework, paket yöneticisi, Node sürümü, ana bağımlılıklar.
 * `excluded`: müşteriyi ele verebilecek adlar (proje/depo adı) — bağımlılık listesinden çıkarılır.
 */
export function profileFromReport(report, { excluded = [] } = {}) {
  const results = Array.isArray(report?.Results) ? report.Results : [];
  const packages = collectPackages(results, excluded);
  const framework = FRAMEWORKS.find(([name]) => packages.has(name));
  const keyDependencies = [...packages.values()]
    .sort((a, b) => a.rank - b.rank || a.name.localeCompare(b.name))
    .slice(0, MAX_KEY_DEPENDENCIES)
    .map(({ name, version }) => ({ name, version }));
  return {
    project_type: framework?.[2] ?? null,
    language: languageOf(results),
    framework: framework?.[1] ?? null,
    framework_version: framework ? packages.get(framework[0]).version : null,
    package_manager: packageManagerOf(results),
    node_version: nodeVersionOf(report),
    key_dependencies: keyDependencies,
  };
}

function fixedVersionOf(raw) {
  // Trivy birden çok sürümü virgülle verir: "1.2.4, 1.3.1" → ilkini göster.
  const first = String(raw || "").split(",")[0].trim();
  return first && first.length <= 60 ? first : null;
}

  if (!report || typeof report !== "object" || !Array.isArray(report.Results ?? [])) {
    throw new TypeError("Geçersiz Trivy raporu");
  }
  const seen = new Set();
  for (const result of report.Results ?? []) {
    for (const vuln of result.Vulnerabilities ?? []) {
      const cve = stringOrNull(vuln.VulnerabilityID, 40);
      if (!cve || !CVE_ID.test(cve) || seen.has(key)) continue;
      seen.add(key);
      const severity = SEVERITIES.includes(String(vuln.Severity).toUpperCase()) ? String(vuln.Severity).toUpperCase() : "UNKNOWN";
        pkg: stringOrNull(vuln.PkgName, 100), installed: stringOrNull(vuln.InstalledVersion, 60),
        fixed: fixedVersionOf(vuln.FixedVersion), cve, severity,
      });
    }
  }
  return {
    },
    profile: profileFromReport(report, { excluded }),
    scanner_version: stringOrNull(report?.Metadata?.TrivyVersion ?? report?.TrivyVersion, 40),
  };
}

/** Framework adı → proje türü (günlük ayrıştırıcı da kullanır). */
export const PROJECT_TYPE_BY_FRAMEWORK = Object.fromEntries(FRAMEWORKS.map(([, name, type]) => [name, type]));
