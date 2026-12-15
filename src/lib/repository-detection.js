// Pure repository deployment detection. No network, no file system: the provider
// modules read a bounded root listing and a few files, then hand them in here.
// Everything returned is DERIVED (flags, hints); no file content is ever echoed.
import {
  ENV_FILE_PRIORITY, MAX_ENV_FILES, MAX_ENV_FILE_BYTES, MAX_ENV_FILE_ENCODED, envNamesFromFiles, resolvePort,
} from "./repository-port.js";

const MAX_ENTRIES = 5_000;
const MAX_ROOT_FILES = 100;
const MAX_NAME_LENGTH = 100;
const COMPARE_NAME_LENGTH = 300;
const MAX_DOCKERFILE_BYTES = 64 * 1024;
const MAX_JSON_ENCODED = 180_000;
const MAX_JSON_BYTES = Math.floor(MAX_JSON_ENCODED / 4) * 3;
const MAX_DOCKERFILE_ENCODED = Math.ceil(MAX_DOCKERFILE_BYTES / 3) * 4;
const MAX_REQUIREMENTS_BYTES = 32 * 1024;
const MAX_REQUIREMENTS_ENCODED = Math.ceil(MAX_REQUIREMENTS_BYTES / 3) * 4;
const MAX_VERSION_FILE_ENCODED = 8_192;
const MAX_VERSION_FILE_BYTES = 4_096;
const MAX_RANGE_LENGTH = 200;

// Same allowed sets as normalizeNodeVersion / normalizePhpVersion / normalizePythonVersion in deployments.js.
const NODE_VERSIONS = new Set(["20", "22"]);
const PHP_VERSIONS = new Set(["8.2", "8.3", "8.4"]);
const PYTHON_VERSIONS = new Set(["3.10", "3.11", "3.12", "3.13"]);

const COMPOSE_FILES = new Set(["docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml"]);
const PYTHON_FILES = new Set(["requirements.txt", "pyproject.toml", "Pipfile"]);

// Build tool -> default publish directory (null = unknown).
const STATIC_TOOLS = new Map([
  ["vite", "/dist"],
  ["astro", "/dist"],
  ["@vue/cli-service", "/dist"],
  ["react-scripts", "/build"],
  ["@docusaurus/core", "/build"],
  ["gatsby", "/public"],
  ["@11ty/eleventy", null],
  ["vitepress", null],
  ["vuepress", null],
]);
const SERVER_FRAMEWORKS = new Set([
  "express", "fastify", "koa", "hono", "@nestjs/core", "next", "nuxt", "@sveltejs/kit",
  "react-router", "@astrojs/node", "@hapi/hapi", "restify", "@adonisjs/core",
]);
const SERVER_FRAMEWORK_PREFIXES = ["@remix-run/", "@react-router/"];

// C0/C1 controls, zero-width and bidi formatting characters, line/paragraph separators, BOM.
const UNSAFE_RANGES = [[0x0000, 0x001f], [0x007f, 0x009f], [0x200b, 0x200f], [0x2028, 0x202e], [0x2060, 0x206f], [0xfeff, 0xfeff]];
const UNSAFE_NAME_CHARS = new RegExp(`[${UNSAFE_RANGES.map(([from, to]) => `${String.fromCharCode(from)}-${String.fromCharCode(to)}`).join("")}]`, "g");

const isPlainObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** Strip control/bidi characters and cap the length. Returns null for names that end up empty. */
export function sanitizeEntryName(name) {
  if (typeof name !== "string") return null;
  const cleaned = name.slice(0, COMPARE_NAME_LENGTH).replace(UNSAFE_NAME_CHARS, "").trim().slice(0, MAX_NAME_LENGTH).trim();
  return cleaned || null;
}

/** Entries are provider-neutral `{ name, type, size? }` (or plain strings = files). Unknown shapes are dropped. */
function normalizeEntries(entries) {
  if (!Array.isArray(entries)) return [];
  const result = [];
  for (const entry of entries.slice(0, MAX_ENTRIES)) {
    const raw = typeof entry === "string" ? { name: entry, type: "file" } : entry;
    if (!isPlainObject(raw) || typeof raw.name !== "string" || !raw.name) continue;
    const size = Number.isFinite(raw.size) && raw.size >= 0 ? raw.size : null;
    result.push({ name: raw.name.slice(0, COMPARE_NAME_LENGTH), type: typeof raw.type === "string" ? raw.type : "file", size });
  }
  return result;
}

const fileEntries = (entries) => normalizeEntries(entries).filter((entry) => entry.type === "file");

/** Smallest version a semver-ish range allows. parts=1 -> major (number); parts=2 -> "major.minor". Null when unsure. */
export function minimumVersionFromRange(range, parts) {
  if (typeof range !== "string" || range.length > MAX_RANGE_LENGTH || (parts !== 1 && parts !== 2)) return null;
  const alternatives = range.trim().split(/\|\|?/);
  let lowest = null;
  for (const alternative of alternatives) {
    const minimum = alternativeMinimum(alternative, parts);
    if (minimum === null) return null;
    if (lowest === null || compareVersions(minimum, lowest) < 0) lowest = minimum;
  }
  return lowest === null ? null : parts === 1 ? lowest[0] : `${lowest[0]}.${lowest[1]}`;
}

const compareVersions = (left, right) => left[0] - right[0] || (left[1] ?? 0) - (right[1] ?? 0);

function alternativeMinimum(alternative, parts) {
  let text = alternative.trim();
  if (!text) return null;
  const hyphen = text.split(/\s+-\s+/);
  if (hyphen.length === 2) text = hyphen[0];
  else if (hyphen.length > 2) return null;
  const tokens = text.replace(/(>=|<=|>|<|=|\^|~)\s+/g, "$1").split(/[\s,]+/).filter(Boolean);
  let lower = null;
  for (const token of tokens) {
    const match = /^(>=|<=|>|<|=|\^|~)?v?(\d+)(?:\.(\d+|x|\*))?(?:\.(\d+|x|\*))?$/i.exec(token);
    if (!match) return null;
    const [, operator = "", major, minor] = match;
    if (operator === "<" || operator === "<=") continue;
    if (operator === ">") return null;
    if (/^[x*]$/i.test(minor || "")) { if (parts === 2) return null; }
    if (parts === 2 && minor === undefined) return null;
    const candidate = [Number(major), parts === 2 ? Number(minor) : 0];
    if (!candidate.every(Number.isSafeInteger)) return null;
    if (lower === null || compareVersions(candidate, lower) > 0) lower = candidate;
  }
  return lower;
}

function supportedVersion(range, parts, allowed) {
  const minimum = minimumVersionFromRange(range, parts);
  if (minimum === null) return null;
  const version = String(minimum);
  return allowed.has(version) ? version : null;
}

function pythonHint(file) {
  if (!isPlainObject(file) || typeof file.text !== "string" || file.text.length > MAX_VERSION_FILE_BYTES) return null;
  const line = file.text.split(/\r?\n/).map((value) => value.trim()).find((value) => value && !value.startsWith("#"));
  if (!line) return null;
  let match = null;
  if (file.name === ".python-version") match = /^(3\.\d{1,2})(?:\.(?:\d+|x))?$/.exec(line);
  else if (file.name === "runtime.txt") match = /^python-(3\.\d{1,2})(?:\.(?:\d+|x))?$/.exec(line);
  return match && PYTHON_VERSIONS.has(match[1]) ? match[1] : null;
}

/** First TCP `EXPOSE <port>` of a Dockerfile of at most 64KB; null when unsure. */
export function parseDockerfilePort(text) {
  if (typeof text !== "string" || Buffer.byteLength(text) > MAX_DOCKERFILE_BYTES) return null;
  for (const rawLine of text.split(/\r?\n/)) {
    const match = /^\s*EXPOSE\s+(.*)$/i.exec(rawLine);
    if (!match) continue;
    for (const token of match[1].replace(/\s#.*$/, "").split(/\s+/)) {
      const port = /^(\d{1,5})(?:\/(tcp|udp))?$/i.exec(token);
      if (!port || port[2]?.toLowerCase() === "udp") continue;
      const value = Number(port[1]);
      if (value >= 1 && value <= 65_535) return value;
    }
  }
  return null;
}

function dependencyNames(manifest) {
  const names = new Set();
  for (const field of ["dependencies", "devDependencies"]) {
    if (isPlainObject(manifest[field])) for (const name of Object.keys(manifest[field])) names.add(name);
  }
  return names;
}

const isServerFramework = (name) => SERVER_FRAMEWORKS.has(name) || SERVER_FRAMEWORK_PREFIXES.some((prefix) => name.startsWith(prefix));

/** { staticSite, publishDirectoryHint } for a package.json based project. */
function staticPackage(manifest) {
  if (!isPlainObject(manifest) || !isPlainObject(manifest.scripts)) return null;
  const build = manifest.scripts.build;
  if (typeof build !== "string" || !build.trim()) return null;
  const names = dependencyNames(manifest);
  const tools = [...STATIC_TOOLS.keys()].filter((name) => names.has(name));
  if (!tools.length || [...names].some(isServerFramework)) return null;
  const hints = new Set(tools.map((name) => STATIC_TOOLS.get(name)));
  return { publishDirectoryHint: hints.size === 1 ? [...hints][0] : null };
}

// Ağır derleme sinyalleri: derleme başlamadan "neden uzun sürebilir" sorusunu yanıtlar. Yalnız KOD döner
// (panel metni 5 dilde kendisi yazar). `measured` yalnız ölçülmüş üretim verisi olan sinyallerde vardır:
//   bla_cold_73_chunks   BLA sertleştirme, 73 chunk, önbellek boş: 39-100 sn
//   next_build_sample    docs/ops/npm-layer-cache.md, 7 Ekim 2026 Next.js derlemesi: next build 169-184 sn
//   tsc_build_sample     statik bir derlemede `tsc -b`: ~16 sn
const MEASURED = {
  bla: { minSeconds: 39, maxSeconds: 100, basis: "bla_cold_73_chunks" },
  next: { minSeconds: 169, maxSeconds: 184, basis: "next_build_sample" },
  tscBuild: { minSeconds: 16, maxSeconds: 16, basis: "tsc_build_sample" },
};
// shortcut: 1 MB eşiği ölçüme dayanmıyor (yalnız "uzun sürebilir" denir); kurulum süresi ölçülünce güncelle.
const LARGE_LOCKFILE_BYTES = 1_000_000;
const MONOREPO_FILES = ["turbo.json", "nx.json", "pnpm-workspace.yaml", "lerna.json", "rush.json"];
const NATIVE_PACKAGES = ["node-sass", "bcrypt", "canvas", "sqlite3", "better-sqlite3", "node-gyp"];
const BUILD_SCRIPT_NAMES = ["preinstall", "install", "postinstall", "prebuild", "build", "postbuild"];

/**
 * Derlemeyi uzatan, depo kökünden görülebilen özellikler. Saf; içerik döndürmez, yalnız kod/güven/paket adı.
 * confidence: "high" (betikte/bağımlılıkta doğrudan görüldü) | "medium" | "low" (olası).
 */
export function heavyBuildSignals({ entries, manifest, requirementsText } = {}) {
  const signals = [];
  const add = (code, confidence, extra = {}) => signals.push({ code, confidence, ...extra });
  const fileMap = new Map(fileEntries(entries).map((entry) => [entry.name, entry]));
  const pkg = isPlainObject(manifest) ? manifest : null;
  const deps = pkg ? dependencyNames(pkg) : new Set();
  const scripts = pkg && isPlainObject(pkg.scripts) ? pkg.scripts : {};
  const buildScripts = BUILD_SCRIPT_NAMES.map((name) => scripts[name]).filter((value) => typeof value === "string").join(" && ").slice(0, 4_000);

  const blaScript = /\bbla(?:-agents)?\s+(?:harden|protect)\b|\bbla_harden\b/.test(buildScripts);
  if (deps.has("bla-agents") || blaScript) add("bla_hardening", blaScript ? "high" : "medium", { measured: MEASURED.bla });

  if (deps.has("next")) add("nextjs", /\bnext\s+build\b/.test(buildScripts) ? "high" : "medium", { measured: MEASURED.next });

  const tscBuild = /\btsc\s+(?:-b|--build)\b/.test(buildScripts);
  if (tscBuild || /\b(?:tsc|vue-tsc|svelte-check)\b|\bastro\s+check\b/.test(buildScripts)) {
    add("typecheck_in_build", "high", tscBuild ? { measured: MEASURED.tscBuild } : {});
  }

  if ((pkg && (Array.isArray(pkg.workspaces) || isPlainObject(pkg.workspaces))) || MONOREPO_FILES.some((name) => fileMap.has(name))) add("monorepo", "high");

  if (deps.has("puppeteer")) add("puppeteer_download", "high");
  if (deps.has("cypress")) add("cypress_download", "high");
  if (/\bplaywright\s+install\b/.test(buildScripts)) add("playwright_install", "high");
  if (/\bprisma\s+generate\b/.test(buildScripts) || deps.has("@prisma/client")) add("prisma_generate", "medium");
  const sharpRange = pkg ? [pkg.dependencies, pkg.devDependencies].find((field) => isPlainObject(field) && typeof field.sharp === "string")?.sharp : null;
  const sharpMinimum = sharpRange ? minimumVersionFromRange(sharpRange, 2) : null;
  // 0.33 öncesi sharp kurulumda libvips indirir ya da kaynaktan derler; 0.33+ hazır @img ikilileriyle gelir.
  if (sharpMinimum && /^0\.(?:[0-9]|[12][0-9]|3[0-2])$/.test(sharpMinimum)) add("sharp_legacy", "medium");
  const natives = NATIVE_PACKAGES.filter((name) => deps.has(name));
  if (natives.length) add("native_modules", "low", { packages: natives });

  const lock = ["package-lock.json", "yarn.lock", "pnpm-lock.yaml"].map((name) => fileMap.get(name)).find((entry) => entry?.size >= LARGE_LOCKFILE_BYTES);
  if (lock) add("large_lockfile", "medium");

  if (typeof requirementsText === "string") {
    const names = new Set(requirementsText.split(/\r?\n/).slice(0, 2_000)
      .map((line) => /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)/.exec(line.replace(/#.*$/, ""))?.[1]?.toLowerCase()).filter(Boolean));
    if (names.has("torch")) add("pytorch", "high");
    if (names.has("tensorflow") || names.has("tensorflow-gpu")) add("tensorflow", "high");
  }
  return signals;
}

/**
 * Derive how a repository should be deployed from already-fetched root data.
 * Conservative: unsure -> false/null. Compose is never recommended (not run as-is here).
 */
export function detectDeployment({ entries, manifest, composer, dockerfileText, pythonVersionFile, envFiles, requirementsText } = {}) {
  const files = new Set(fileEntries(entries).map((entry) => entry.name));
  const has = (name) => files.has(name);
  const rootFiles = [...new Set(normalizeEntries(entries).map((entry) => sanitizeEntryName(entry.name)).filter(Boolean))].slice(0, MAX_ROOT_FILES);

  const dockerfile = has("Dockerfile");
  const dockerCompose = [...COMPOSE_FILES].some(has);
  const packageJson = has("package.json");
  const composerJson = has("composer.json");
  const python = [...PYTHON_FILES].some(has);
  const staticIndex = has("index.html");
  const nixpacksLanguage = packageJson || composerJson || python;

  const packageStatic = packageJson && !composerJson && !python && !dockerfile ? staticPackage(manifest) : null;
  const plainStatic = staticIndex && !nixpacksLanguage && !dockerfile;
  const staticSite = plainStatic || packageStatic !== null;

  let recommended = null;
  if (dockerfile) recommended = "dockerfile";
  else if (dockerCompose) recommended = nixpacksLanguage ? "nixpacks" : null;
  else if (staticSite) recommended = "static";
  else if (nixpacksLanguage) recommended = "nixpacks";

  // Env files are parsed in memory; only identifier names and a validated port number survive (see repository-port.js).
  const { portHint, portSource, portFile } = resolvePort({
    dockerfilePort: dockerfile ? parseDockerfilePort(dockerfileText) : null,
    envFiles, manifest: packageJson ? manifest : null, composer: composerJson ? composer : null, requirementsText, dockerfile, staticSite,
  });
  const { envFile, envNames } = envNamesFromFiles(envFiles);

  return {
    rootFiles,
    dockerfile,
    dockerCompose,
    packageJson,
    composer: composerJson,
    python,
    staticIndex,
    staticSite,
    recommended,
    composeIgnored: dockerCompose,
    publishDirectoryHint: packageStatic?.publishDirectoryHint ?? null,
    versionHints: {
      node: packageJson && isPlainObject(manifest) && isPlainObject(manifest.engines) ? supportedVersion(manifest.engines.node, 1, NODE_VERSIONS) : null,
      python: python ? pythonHint(pythonVersionFile) : null,
      php: composerJson && isPlainObject(composer) && isPlainObject(composer.require) ? supportedVersion(composer.require.php, 2, PHP_VERSIONS) : null,
    },
    portHint,
    portSource,
    portFile,
    envNames,
    envFile,
    buildSignals: heavyBuildSignals({ entries, manifest: packageJson ? manifest : null, requirementsText }),
  };
}

function parseJsonObject(text) {
  if (typeof text !== "string") return null;
  try {
    const parsed = JSON.parse(text);
    return isPlainObject(parsed) ? parsed : null;
  } catch { return null; }
}

/**
 * Provider-neutral read plan: at most composer.json, Dockerfile, ONE of .python-version / runtime.txt, TWO env files
 * (first two regular files <=32KB of .env.example, .env.sample, .env.template, .env.production, .env) and
 * requirements.txt (only without a Dockerfile).
 * `readText(name, maxEncodedLength)` returns decoded text, or null when missing/too large/not a regular file.
 * Read errors propagate; the caller turns them into `detection: null`.
 */
export async function gatherDetectionInputs({ entries, readText }) {
  const files = new Map(fileEntries(entries).map((entry) => [entry.name, entry]));
  const fits = (name, maxBytes) => files.has(name) && (files.get(name).size === null || files.get(name).size <= maxBytes);
  const pythonName = [".python-version", "runtime.txt"].find((name) => fits(name, MAX_VERSION_FILE_BYTES)) ?? null;
  const envNames = ENV_FILE_PRIORITY.filter((name) => fits(name, MAX_ENV_FILE_BYTES)).slice(0, MAX_ENV_FILES);
  const [composerText, dockerfile, pythonText, requirements, ...envTexts] = await Promise.all([
    fits("composer.json", MAX_JSON_BYTES) ? readText("composer.json", MAX_JSON_ENCODED) : null,
    fits("Dockerfile", MAX_DOCKERFILE_BYTES) ? readText("Dockerfile", MAX_DOCKERFILE_ENCODED) : null,
    pythonName ? readText(pythonName, MAX_VERSION_FILE_ENCODED) : null,
    !files.has("Dockerfile") && fits("requirements.txt", MAX_REQUIREMENTS_BYTES) ? readText("requirements.txt", MAX_REQUIREMENTS_ENCODED) : null,
    ...envNames.map((name) => readText(name, MAX_ENV_FILE_ENCODED)),
  ]);
  const envFiles = envNames
    .map((name, index) => ({ name, text: envTexts[index] }))
    .filter((file) => typeof file.text === "string" && Buffer.byteLength(file.text) <= MAX_ENV_FILE_BYTES);
  return {
    composer: parseJsonObject(composerText),
    dockerfileText: typeof dockerfile === "string" && Buffer.byteLength(dockerfile) <= MAX_DOCKERFILE_BYTES ? dockerfile : null,
    pythonVersionFile: pythonName && typeof pythonText === "string" ? { name: pythonName, text: pythonText } : null,
    requirementsText: typeof requirements === "string" ? requirements : null,
    envFiles,
  };
}

/** Decode a provider contents payload ({ content, encoding: "base64" }) bounded by its encoded length; null otherwise. */
export function decodeContentPayload(payload, maxEncoded) {
  if (!isPlainObject(payload) || payload.encoding !== "base64") return null;
  const encoded = String(payload.content || "").replace(/\s/g, "");
  if (!encoded || encoded.length > maxEncoded) return null;
  return Buffer.from(encoded, "base64").toString("utf8");
}
