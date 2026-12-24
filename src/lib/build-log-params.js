// Başarısız derleme logundan girdi parametrelerini çıkarır (Nixpacks planı, npm/pnpm/yarn satırları,
// Node sürümü). Alanlar bulunamazsa null olur. Yalnızca kural tabanlı; LLM yoktur.
// Gizlilik: proje/depo adı ve kapsamlı özel paket adları sonuca girmez.
import { MAX_KEY_DEPENDENCIES, PROJECT_TYPE_BY_FRAMEWORK, isSafePackageName } from "./image-scan-report.js";

const SEMVER = String.raw`\d+\.\d+\.\d+(?:-[\w.]+)?`;
const NAME = String.raw`(?:@[\w.-]+\/)?[\w.-]+`;
const MAX_LINES = 5000;

const PM_RULES = [
  ["pnpm", /\bpnpm (?:i|install|add|run|exec)\b|\bpnpm-\d|\bpnpm-lock\.yaml/i],
  ["yarn", /\byarn (?:install|add|run|--frozen-lockfile)\b|\byarn v?\d+\.\d|\byarn\.lock/i],
  ["bun", /\bbun (?:install|i|run|add)\b|\bbun\.lockb?/i],
  ["npm", /\bnpm (?:ci|install|i|run|warn|ERR!|notice)\b|\bnpm (?:warn|ERR!)|\bnpm-\d|\bpackage-lock\.json/i],
  ["pip", /\bpip3? install\b|\bSuccessfully installed\b/i],
  ["poetry", /\bpoetry (?:install|build)\b/i],
  ["composer", /\bcomposer (?:install|update|require)\b/i],
  ["bundler", /\bbundle (?:install|exec)\b/i],
  ["gomod", /\bgo (?:mod download|build)\b/i],
  ["cargo", /\bcargo (?:build|fetch)\b/i],
];
const LANGUAGE_BY_PM = {
  npm: "node", pnpm: "node", yarn: "node", bun: "node", pip: "python", poetry: "python",
  composer: "php", bundler: "ruby", gomod: "go", cargo: "rust",
};

const FRAMEWORK_RULES = [
  // [framework, sürüm yakalayan düzenli ifade, paket adı (bağımlılık sözlüğünde)]
  ["next", new RegExp(String.raw`Next\.js (${SEMVER})`, "i"), "next"],
  ["nuxt", new RegExp(String.raw`Nuxt (?:v)?(${SEMVER})`, "i"), "nuxt"],
  ["vite", new RegExp(String.raw`\bvite v(${SEMVER})`, "i"), "vite"],
  ["nest", null, "@nestjs/core"],
  ["fastify", null, "fastify"],
  ["express", null, "express"],
  ["django", new RegExp(String.raw`\bDjango-(${SEMVER})`), "django"],
  ["fastapi", new RegExp(String.raw`\bfastapi-(${SEMVER})`, "i"), "fastapi"],
  ["flask", new RegExp(String.raw`\bFlask-(${SEMVER})`), "flask"],
  ["laravel", new RegExp(String.raw`laravel\/framework \(v?(${SEMVER})\)`), null],
];

const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const first = (text, patterns) => {
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match) return match[1];
  }
  return null;
};

function nodeVersion(text) {
  const explicit = first(text, [
    new RegExp(String.raw`Node\.js v?(\d+(?:\.\d+){0,2})`, "i"),
    new RegExp(String.raw`\bnode v(\d+\.\d+\.\d+)`, "i"),
    new RegExp(String.raw`Using Node(?:\.js)? (?:version )?v?(\d+(?:\.\d+){0,2})`, "i"),
    new RegExp(String.raw`NODE_VERSION[= ]v?(\d+(?:\.\d+){0,2})`),
    new RegExp(String.raw`FROM node:(\d+(?:\.\d+){0,2})`, "i"),
    new RegExp(String.raw`\bGot "(\d+(?:\.\d+){0,2})`),
  ]);
  return explicit ?? first(text, [/\bnodejs[_-](\d+)\b/i, /\bnode(?:js)?@(\d+)\b/i]);
}

/** Satır biçimleri: yalnızca tam sürümlü, kayıt defteri kaynaklı bağımlılıklar toplanır. */
function dependencies(lines, excluded) {
  const own = new Set(excluded.filter(Boolean).map((entry) => String(entry).toLowerCase()));
  // `> uygulama@1.0.0 build` ve `from uygulama@1.0.0` satırlarındaki ad projeye aittir.
  for (const line of lines) {
    for (const match of line.matchAll(new RegExp(String.raw`^> (${NAME})@${SEMVER} `, "g"))) own.add(match[1].toLowerCase());
    for (const match of line.matchAll(new RegExp(String.raw`\bfrom (${NAME})@`, "g"))) own.add(match[1].toLowerCase());
  }
  const found = new Map();
  const add = (name, version) => {
    const key = String(name).toLowerCase();
    if (!found.has(key) && isSafePackageName(key, [...own])) found.set(key, { name: key, version });
  };
  const npmShapes = [
    new RegExp(String.raw`^\s*\+ (${NAME})@(${SEMVER})\s*$`),
    new RegExp(String.raw`^\s*\+ (${NAME}) (${SEMVER})\s*$`),
    new RegExp(String.raw`^\s*(?:npm (?:warn|WARN) deprecated )(${NAME})@(${SEMVER}):`, "i"),
    new RegExp(String.raw`^\s*(?:npm ERR! |npm error )?(?:Found|peer|dev|optional): (${NAME})@(${SEMVER})`),
  ];
  for (const line of lines) {
    for (const shape of npmShapes) {
      const match = shape.exec(line);
      if (match) add(match[1], match[2]);
    }
    const pip = /^Successfully installed (.+)$/.exec(line);
    if (pip) {
      for (const token of pip[1].split(/\s+/)) {
        const match = new RegExp(String.raw`^([A-Za-z0-9_.]+)-(${SEMVER})$`).exec(token);
        if (match) add(match[1], match[2]);
      }
    }
  }
  return found;
}

/** @returns {{project_type, language, framework, framework_version, package_manager, node_version, key_dependencies}} */
export function parseBuildLogParams(rawText, { excluded = [] } = {}) {
  const text = String(rawText || "").replace(ANSI, "");
  const lines = text.split("\n").slice(0, MAX_LINES);
  const joined = lines.join("\n");
  const deps = dependencies(lines, excluded);

  const packageManager = PM_RULES.find(([, pattern]) => pattern.test(joined))?.[0] ?? null;
  let framework = null;
  let frameworkVersion = null;
  for (const [name, pattern, pkg] of FRAMEWORK_RULES) {
    const fromLog = pattern ? first(joined, [pattern]) : null;
    const fromDeps = pkg ? deps.get(pkg)?.version : null;
    if (fromLog || fromDeps) { framework = name; frameworkVersion = fromLog ?? fromDeps; break; }
  }
  const language = (packageManager && LANGUAGE_BY_PM[packageManager])
    ?? (/\bnixpacks\b[\s\S]{0,400}\bnode\b|\bnodejs[_-]\d/i.test(joined) ? "node" : null);

  return {
    project_type: framework ? PROJECT_TYPE_BY_FRAMEWORK[framework] ?? null : null,
    language,
    framework,
    framework_version: frameworkVersion,
    package_manager: packageManager,
    node_version: nodeVersion(joined),
    key_dependencies: [...deps.values()].slice(0, MAX_KEY_DEPENDENCIES),
  };
}
