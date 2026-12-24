// Kod dışı, ortamdan gelen derleme hataları için günlükten öğrenilen güvenli düzeltmeler (SAF modül: ağ, dosya yok).
// Müşterinin deposuna asla dokunmaz; yalnız DeployVera ayarı veya derleme değişkeni üretir. Uygulama build-preflight-gate.js,
// tek seferlik yeniden derleme build-auto-heal.js (proje + neden başına 7 günde bir). Gerçek kod hatası (tip hatası vb.) eşleşmez.
// Veri: 2026-10/12 arası 120 başarısız derlemenin 17'si Node sürümü, 2'si devDependencies eksikliği, 1'i PEP 668 idi.

const BUILDERS = new Set(["nixpacks", "railpack"]);
const MIN_MAJOR = 18;
const MAX_MAJOR = 26;
// Nixpacks imajı (nixpkgs 2025-04) Node 22'yi 22.11'de tutar; ince sürüm sabitlenemez, Railpack (mise) sabitleyebilir.
const NIXPACKS_NODE_CURRENT = { 22: [22, 11, 0] };
// Node'da require(ESM) bu sürümlerden itibaren bayraksız çalışır.
const REQUIRE_ESM_FROM = { 20: [20, 19], 22: [22, 12] };

const compare = (a, b) => (a[0] - b[0]) || ((a[1] ?? 0) - (b[1] ?? 0));

/** "^20.19.0 || >=22.12.0" -> [[20,19],[22,12]] (yalnız alt sınırlar; üst sınırlar ve aralıklar yok sayılır). */
export function nodeRangeFloors(range) {
  const floors = [];
  for (const alt of String(range || "").split("||")) {
    const match = /^\s*(?:>=|\^|~|=)?\s*v?(\d{1,2})(?:\.(\d{1,3}|x|\*))?(?:\.(?:\d{1,3}|x|\*))?\s*$/.exec(alt);
    if (!match) continue;
    const major = Number(match[1]);
    if (major < MIN_MAJOR || major > MAX_MAJOR) continue;
    floors.push([major, /^\d+$/.test(match[2] ?? "") ? Number(match[2]) : 0]);
  }
  return floors;
}

function currentNodeFromLog(text) {
  const match = /current:\s*\{\s*node:\s*'v(\d{1,2})\.(\d{1,3})\.\d+'/.exec(text) || /\bNode\.js v(\d{1,2})\.(\d{1,3})\.\d+/.exec(text);
  if (match) return [Number(match[1]), Number(match[2])];
  const planned = /NIXPACKS_NODE_VERSION=(\d{1,2})\b/.exec(text);
  const nix = planned && NIXPACKS_NODE_CURRENT[planned[1]];
  return nix ? [nix[0], nix[1]] : null;
}

/** Günlükte eski Node nedeniyle düşüş varsa gereken en küçük "major.minor"; yoksa null. */
export function requiredNodeFromLog(text) {
  const current = currentNodeFromLog(text);
  if (!current) return null;
  const needed = [];
  // npm EBADENGINE "required: { node: '...' }" ve Astro gibi araçların "supported version: \">=22.12.0\"" satırı.
  for (const match of text.matchAll(/required:\s*\{\s*node:\s*'([^']{1,80})'|Node(?:\.js)? v\d+\.\d+\.\d+ is not supported[\s\S]{0,160}?supported version:\s*"([^"]{1,80})"/g)) {
    const floors = nodeRangeFloors(match[1] ?? match[2]);
    const sameMajor = floors.find((floor) => floor[0] === current[0]);
    if (sameMajor) { if (compare(sameMajor, current) > 0) needed.push(sameMajor); continue; }
    const higher = floors.filter((floor) => floor[0] > current[0]).sort(compare)[0];
    if (higher) needed.push(higher);
  }
  if (!needed.length && /require\(\) of ES Module[\s\S]{0,200}not supported|ERR_REQUIRE_ESM/.test(text)) {
    const from = REQUIRE_ESM_FROM[current[0]];
    if (from && compare(current, from) < 0) needed.push(from);
  }
  const best = needed.sort(compare).pop();
  return best ? { version: `${best[0]}.${best[1]}`, current: `${current[0]}.${current[1]}` } : null;
}

const fix = (code, message, action, kb) => ({ severity: "fix", code, message, fix: action, kb, learned: true });
const advice = (code, message, kb) => ({ severity: "warn", code, message, kb, learned: true });

function nodeVersionFinding(text, settings, envKeys) {
  const need = requiredNodeFromLog(text);
  if (!need) return null;
  const { version, current } = need;
  const pack = String(settings.buildPack || "");
  const [major] = version.split(".");
  if (pack === "railpack" && !envKeys.includes("RAILPACK_NODE_VERSION")) {
    return fix("node_version_bumped", {
      tr: `Son derleme, bu proje Node ${current} ile derlendiği için durdu; bağımlılıklar Node ${version} veya üstünü ister. Node ${version} seçildi (RAILPACK_NODE_VERSION) ve bir kez yeniden derlenecek. Kalıcı çözüm: package.json engines.node alanını ve bu değişkeni aynı sürümde tutun.`,
      en: `The last build stopped because this project was built with Node ${current}, but its dependencies need Node ${version} or newer. Node ${version} was selected (RAILPACK_NODE_VERSION) and the build is retried once. For a lasting fix, keep package.json engines.node and this variable on the same version.`,
    }, { field: "env", key: "RAILPACK_NODE_VERSION", to: version }, "node_version");
  }
  if (pack === "nixpacks") {
    return fix("node_version_bumped", {
      tr: `Son derleme, Nixpacks'in Node ${current} sürümü bağımlılıkların istediği ${version} veya üstünü karşılamadığı için durdu (Nixpacks ince sürüm sabitleyemez). Derleme yöntemi Railpack'e alındı ve Node ${version} seçildi; bir kez yeniden derlenecek. Eski yönteme dönmek için Derleme ayarlarından Nixpacks'i seçin.`,
      en: `The last build stopped because Nixpacks' Node ${current} does not meet the ${version} or newer your dependencies need (Nixpacks cannot pin a minor version). The build method was switched to Railpack with Node ${version}, and the build is retried once. To go back, pick Nixpacks under Build settings.`,
    }, { field: "buildPack", from: "nixpacks", to: "railpack", env: { key: "RAILPACK_NODE_VERSION", value: version } }, "node_version");
  }
  if (pack === "railpack") {
    return advice("node_version_manual", {
      tr: `Son derleme, Node ${current} bağımlılıkların istediği ${version} veya üstünü karşılamadığı için durdu. Ortam değişkenleri bölümünde RAILPACK_NODE_VERSION değerini ${version} (veya daha yenisi) yapın; sizin girdiğiniz değere otomatik dokunmadık.`,
      en: `The last build stopped because Node ${current} does not meet the ${version} or newer your dependencies need. Under Environment variables set RAILPACK_NODE_VERSION to ${version} (or newer); we did not change the value you entered.`,
    }, "node_version");
  }
  const dockerHint = Number(major);
  return advice("node_version_manual", {
    tr: `Son derleme, Node ${current} bağımlılıkların istediği ${version} veya üstünü karşılamadığı için durdu. Dockerfile'ınızdaki Node imajını güncelleyin (ör. FROM node:${dockerHint}.${version.split(".")[1]}-slim) ya da Derleme ayarlarından Railpack'i seçip RAILPACK_NODE_VERSION=${version} ekleyin.`,
    en: `The last build stopped because Node ${current} does not meet the ${version} or newer your dependencies need. Update the Node image in your Dockerfile (for example FROM node:${dockerHint}.${version.split(".")[1]}-slim), or pick Railpack under Build settings and add RAILPACK_NODE_VERSION=${version}.`,
  }, "node_version");
}

// PEP 668: sistem Python'una pip ile kurulamaz; derleme değişkeni pip'e izin verir (derleme kabuğu zaten tek kullanımlık).
const PEP668 = /error: externally-managed-environment/;

function pythonFinding(text, settings, envKeys) {
  if (!PEP668.test(text)) return null;
  if (!BUILDERS.has(String(settings.buildPack || ""))) {
    return advice("pip_externally_managed_manual", {
      tr: "Son derleme, pip sistem Python'una kurulum yapamadığı (PEP 668, externally-managed-environment) için durdu. Dockerfile'ınızda önce `python -m venv /venv` ile sanal ortam oluşturup pip'i oradan çalıştırın ya da pip komutuna --break-system-packages ekleyin.",
      en: "The last build stopped because pip cannot install into the system Python (PEP 668, externally-managed-environment). In your Dockerfile, create a virtualenv first (python -m venv /venv) and run pip from it, or add --break-system-packages to the pip command.",
    }, "dependencies");
  }
  if (envKeys.includes("PIP_BREAK_SYSTEM_PACKAGES")) return null;
  return fix("pip_break_system_packages", {
    tr: "Son derleme, pip sistem Python'una kurulum yapamadığı (PEP 668, externally-managed-environment) için durdu. Derleme değişkeni PIP_BREAK_SYSTEM_PACKAGES=1 eklendi ve bir kez yeniden derlenecek. Kalıcı çözüm: bağımlılıkları bir sanal ortama (venv) kurmak.",
    en: "The last build stopped because pip cannot install into the system Python (PEP 668, externally-managed-environment). The build variable PIP_BREAK_SYSTEM_PACKAGES=1 was added and the build is retried once. For a lasting fix, install dependencies into a virtualenv (venv).",
  }, { field: "env", key: "PIP_BREAK_SYSTEM_PACKAGES", to: "1" }, "dependencies");
}

// Coolify NODE_ENV'in derleme zamanında olduğunu uyarır; npm devDependencies'i kurmaz -> tsc/vite "not found" (127).
const BUILD_NODE_ENV = /Build-time environment variable warning: NODE_ENV/;
const TOOL_NOT_FOUND = /(?:sh|bash): (?:line \d+: )?(?:\d+: )?[\w@./-]{1,60}: (?:command )?not found/;

function nodeEnvFinding(text, envKeys) {
  if (!BUILD_NODE_ENV.test(text) || !/exit code: 127\b/.test(text) || !TOOL_NOT_FOUND.test(text)) return null;
  if (!envKeys.includes("NODE_ENV")) return null;
  return fix("node_env_build_time", {
    tr: "Son derleme, NODE_ENV=production değişkeni derleme sırasında da uygulandığı için devDependencies kurulmadı ve derleme aracı (ör. tsc, vite) bulunamadı. NODE_ENV artık yalnız çalışma zamanında uygulanıyor; bir kez yeniden derlenecek. Değişkeni Ortam değişkenleri bölümünde \"Derleme zamanı\" kutusunu kapalı tutarak koruyabilirsiniz.",
    en: "The last build did not install devDependencies because NODE_ENV=production also applied during the build, so the build tool (for example tsc or vite) was not found. NODE_ENV now applies at runtime only, and the build is retried once. Keep it that way by leaving the \"Build time\" box off for this variable under Environment variables.",
  }, { field: "envRuntimeOnly", key: "NODE_ENV" }, "missing_module");
}

/** @returns {object|null} tek bir bulgu (en fazla bir düzeltme/uyarı) */
export function evaluateEnvFixes({ logText = "", settings = {}, envKeys = [] } = {}) {
  const text = String(logText);
  const keys = Array.isArray(envKeys) ? envKeys : [];
  const nodeEnv = nodeEnvFinding(text, keys);
  if (nodeEnv) return nodeEnv;
  if (/EBADENGINE|ERR_REQUIRE_ESM|require\(\) of ES Module|Node(?:\.js)? v\d+\.\d+\.\d+ is not supported/.test(text)) {
    const found = nodeVersionFinding(text, settings, keys);
    if (found) return found;
  }
  return pythonFinding(text, settings, keys);
}
