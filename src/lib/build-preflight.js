// Derleme öncesi ön kontrol (build preflight). SAF modül: ağ, dosya sistemi, LLM yok.
// Girdi: depo kökünden zaten okunmuş sınırlı veriler (repository-detection.js) + uygulamanın
// mevcut derleme ayarları. Çıktı: bulgu listesi. Hiçbir dosya içeriği veya ortam değeri döndürülmez;
// yalnız türetilmiş kodlar, dosya adları, port/sürüm sayıları ve değişken ADLARI.
//
// Önem dereceleri:
//   block — yüksek güven: bu ayarlarla derleme/çalıştırma kesin başarısız olur (docs/kb build-hatalari).
//   fix   — güvenli otomatik düzeltme: `fix` alanındaki ayar uygulanırsa sorun ortadan kalkar.
//   warn  — olası sorun; derleme engellenmez.

import { evaluateEnvFixes } from "./build-env-fixes.js";

const NODE_PACKS = new Set(["nixpacks", "railpack"]);
const NODE_ENTRY_FILES = ["server.js", "app.js", "main.js", "server.mjs", "app.mjs", "main.mjs"];
const START_OVERRIDE_FILES = ["Procfile", "nixpacks.toml", "nixpacks.json", "railpack.json"];
const LOCKFILES = ["package-lock.json", "yarn.lock", "pnpm-lock.yaml", "bun.lockb", "bun.lock"];
const SUPPORTED_NODE_MAJORS = new Set([20, 22]);
// Nixpacks bu bağımlılıklarda start betiği olmadan da başlatabilir (SPA çıktısını Caddy ile sunma, Nuxt .output):
// kesin değil -> engel yerine uyarı.
const NIXPACKS_SELF_START_DEPS = ["vite", "react-scripts", "@angular/core", "@angular/cli", "astro", "@vue/cli-service", "parcel", "nuxt", "gatsby", "@docusaurus/core", "@11ty/eleventy", "vitepress", "vuepress"];
// Varsayılan CMD'si etkileşimli kabuk/REPL olan imajlar: CMD/ENTRYPOINT yoksa konteyner hemen 0 ile çıkar.
const REPL_BASE_IMAGES = /^(?:docker\.io\/)?(?:library\/)?(?:node|python|pypy|golang|alpine|debian|ubuntu|busybox|oven\/bun|denoland\/deno|eclipse-temurin|openjdk|amazoncorretto|ruby|rust|gcc|buildpack-deps)(?::|@|$)/i;
const MAX_LISTED = 10;
const MAX_ROOT_FILES = 100; // repository-detection.js rootFiles üst sınırı

const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

function finding(severity, code, message, extra = {}) {
  return { severity, code, message, ...extra };
}

// Eksik/geliştirme başlatma komutu için soru sormadan seçilen üretim komutu. Yalnız kullanıcı komut girmemişse çalışır
// (Derleme ayarı ve NIXPACKS_START_CMD boş); kullanıcının girdiği komut asla değiştirilmez.
const PROD_SCRIPT_NAMES = ["start:prod", "start:production", "prod", "production", "serve"];
const DEV_SERVER = /\b(?:next|nuxt|vite|astro|react-scripts)\s+dev\b|\bnodemon\b|--watch\b|\btsx\s+watch\b|\bts-node-dev\b/;
const portArg = (port) => (Number.isInteger(port) && port > 0 ? port : null);

/** "nodemon server.js" -> "node server.js" gibi tek dosyalı geliştirme komutunun üretim karşılığı; emin değilse null. */
export function productionCommandFor(command, { deps = new Set(), hasBuildScript = false, port = null } = {}) {
  const text = String(command || "").trim();
  let match = /^(?:npx\s+)?nodemon\s+(?:--\S+\s+)*([\w./-]+\.(?:c|m)?js)$/.exec(text) || /^node\s+--watch\s+([\w./-]+\.(?:c|m)?js)$/.exec(text);
  if (match) return { command: `node ${match[1]}` };
  match = /^(?:npx\s+)?tsx\s+watch\s+([\w./-]+\.(?:c|m)?ts)$/.exec(text) || /^(?:npx\s+)?ts-node-dev\s+(?:--\S+\s+)*([\w./-]+\.ts)$/.exec(text);
  if (match && deps.has("tsx")) return { command: `npx tsx ${match[1]}` };
  if (/^(?:npx\s+)?next\s+dev(?:\s|$)/.test(text) && deps.has("next")) {
    return { command: `npx next start${portArg(port) ? ` -p ${port}` : ""}`, build: hasBuildScript ? null : "npx next build" };
  }
  return null;
}

/** package.json'da start/main yokken başlatma komutu: üretim betiği > Next.js > geliştirme betiğinin karşılığı > giriş dosyası. */
export function inferNodeStart({ scripts = {}, deps = new Set(), entries = [], port = null } = {}) {
  const hasBuildScript = typeof scripts.build === "string" && scripts.build.trim() !== "";
  const prod = PROD_SCRIPT_NAMES.find((name) => typeof scripts[name] === "string" && scripts[name].trim() && !DEV_SERVER.test(scripts[name]));
  if (prod) return { command: `npm run ${prod}`, reason: { tr: `package.json'daki "${prod}" betiği`, en: `the "${prod}" script in package.json` } };
  if (deps.has("next")) {
    return { command: `npx next start${portArg(port) ? ` -p ${port}` : ""}`, build: hasBuildScript ? null : "npx next build", reason: { tr: "Next.js projesi", en: "Next.js project" } };
  }
  const fromDev = typeof scripts.dev === "string" ? productionCommandFor(scripts.dev, { deps, hasBuildScript, port }) : null;
  if (fromDev) return { ...fromDev, reason: { tr: `"dev" betiğinin üretim karşılığı`, en: `the production form of the "dev" script` } };
  if (entries.length) return { command: `node ${entries[0]}`, reason: { tr: `depodaki ${entries[0]} dosyası`, en: `${entries[0]} in the repository` } };
  return null;
}

function startFixFindings(code, inferred) {
  const out = [finding("fix", code, {
    tr: `Başlatma komutunu otomatik seçtik: "${inferred.command}" (${inferred.reason.tr}). Başka bir komut isterseniz Derleme ayarlarından girin; girdiğiniz komutu biz değiştirmeyiz.`,
    en: `We picked the start command automatically: "${inferred.command}" (${inferred.reason.en}). To use another command, set it in Build settings; we never change a command you set.`,
  }, { fix: { field: "startCommand", from: "", to: inferred.command }, kb: "missing_start" })];
  if (inferred.build) {
    out.push(finding("fix", "build_command_inferred", {
      tr: `Derleme komutunu otomatik ekledik: "${inferred.build}" (package.json'da "build" betiği yok).`,
      en: `We added the build command automatically: "${inferred.build}" (package.json has no "build" script).`,
    }, { fix: { field: "buildCommand", from: "", to: inferred.build }, kb: "missing_start" }));
  }
  return out;
}

/** Python: requirements.txt'teki sunucuya ve kökteki giriş dosyasına göre gunicorn/uvicorn komutu; emin değilse null. */
export function inferPythonStart({ requirementsText = "", has = () => false, port = null } = {}) {
  const names = new Set(String(requirementsText || "").split(/\r?\n/).slice(0, 2_000)
    .map((line) => line.trim().toLowerCase().split(/[\s<>=!~;\[#@]/)[0]).filter(Boolean));
  const file = ["app.py", "wsgi.py", "asgi.py", "application.py", "server.py"].find(has);
  const bind = portArg(port);
  if (!file || !bind) return null;
  const module = file.slice(0, -3);
  if (names.has("uvicorn") && (names.has("fastapi") || names.has("starlette"))) return `uvicorn ${module}:app --host 0.0.0.0 --port ${bind}`;
  if (names.has("gunicorn")) return `gunicorn ${module}:${file === "wsgi.py" ? "application" : "app"} --bind 0.0.0.0:${bind}`;
  return null;
}

/** Dockerfile satırlarını devam satırlarını birleştirerek döndürür (yorumlar atılır). */
function dockerInstructions(text) {
  const out = [];
  let current = "";
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.replace(/^\s+/, "");
    if (!current && (line.startsWith("#") || !line.trim())) continue;
    if (/\\\s*$/.test(line)) { current += `${line.replace(/\\\s*$/, "")} `; continue; }
    current += line;
    if (current.trim()) out.push(current.trim());
    current = "";
  }
  if (current.trim()) out.push(current.trim());
  return out;
}

function instructionArgs(rest) {
  const trimmed = rest.trim();
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed) && parsed.every((item) => typeof item === "string")) return parsed;
    } catch { /* düz biçim */ }
  }
  return trimmed.split(/\s+/).filter(Boolean);
}

/**
 * Dockerfile'ın derleme bağlamından (build context) kopyaladığı kök düzeyindeki dosya adları.
 * `--from=` (aşamalar arası), joker karakter, değişken, URL ve dizin yolları atlanır: yalnız
 * kesin olarak tek bir kök dosyayı işaret eden kaynaklar döner (ör. package-lock.json).
 */
export function dockerfileRootCopySources(text) {
  if (typeof text !== "string") return [];
  const sources = new Set();
  for (const instruction of dockerInstructions(text)) {
    const match = /^(COPY|ADD)\s+(.*)$/i.exec(instruction);
    if (!match) continue;
    const args = instructionArgs(match[2]);
    if (args.some((arg) => /^--from(?:=|$)/i.test(arg))) continue;
    const positional = args.filter((arg) => !arg.startsWith("--"));
    if (positional.length < 2) continue;
    for (let source of positional.slice(0, -1)) {
      source = source.replace(/^\.\//, "").replace(/^\//, "");
      if (!source || source === "." || /[*?[\]$]/.test(source) || /^[a-z]+:\/\//i.test(source)) continue;
      if (source.includes("/") || source.startsWith("..")) continue;
      sources.add(source);
    }
  }
  return [...sources];
}

/** Son aşamada CMD/ENTRYPOINT var mı ve son aşamanın (takma adlar çözülerek) temel imajı. */
export function dockerfileStartInfo(text) {
  if (typeof text !== "string") return null;
  const stages = [];
  for (const instruction of dockerInstructions(text)) {
    const from = /^FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?/i.exec(instruction);
    if (from) { stages.push({ image: from[1], alias: from[2]?.toLowerCase() ?? null, hasStart: false }); continue; }
    if (/^(?:CMD|ENTRYPOINT)\b/i.test(instruction) && stages.length) stages[stages.length - 1].hasStart = true;
  }
  if (!stages.length) return null;
  // Bir aşama önceki bir aşamadan türüyorsa CMD/ENTRYPOINT ve temel imaj ondan miras kalır.
  const resolve = (index, seen = new Set()) => {
    const stage = stages[index];
    if (stage.hasStart) return { hasStart: true, baseImage: stage.image };
    const parent = stages.findIndex((candidate, i) => i < index && candidate.alias === stage.image.toLowerCase());
    if (parent >= 0 && !seen.has(parent)) { seen.add(parent); return resolve(parent, seen); }
    return { hasStart: false, baseImage: stage.image };
  };
  return resolve(stages.length - 1);
}

/** `engines.node` aralığının izin verdiği en küçük major sürüm ve aralık bir alt sürüm şartı koşuyor mu. */
function nodeEngine(manifest) {
  const range = isObject(manifest?.engines) && typeof manifest.engines.node === "string" ? manifest.engines.node.trim().slice(0, 200) : "";
  if (!range) return null;
  const alternatives = range.split(/\|\|/).map((part) => part.trim());
  let lowest = null;
  for (const alternative of alternatives) {
    const match = /(?:>=|\^|~|=|v)?\s*(\d+)(?:\.(\d+|x|\*))?(?:\.(\d+|x|\*))?/.exec(alternative);
    if (!match || /^</.test(alternative)) return null;
    const major = Number(match[1]);
    const minor = /^\d+$/.test(match[2] || "") ? Number(match[2]) : 0;
    if (lowest === null || major < lowest.major || (major === lowest.major && minor < lowest.minor)) lowest = { major, minor, range };
  }
  return lowest;
}

/**
 * @param {object} input
 * @param {object|null} input.manifest   Kök package.json (yoksa null)
 * @param {object} input.detection        detectDeployment() çıktısı (rootFiles, dockerfile, portHint, ...)
 * @param {string|null} input.dockerfileText  Kök Dockerfile metni (<=64KB) — yalnız bellekte işlenir
 * @param {object} input.settings         { buildPack, port, isStatic, baseDirectory, dockerfileLocation, startCommand }
 * @param {string[]} [input.envKeys]      Uygulamada tanımlı ortam değişkeni ADLARI
 * @param {number|null} [input.envPort]   Uygulamada tanımlı PORT değişkeninin sayısal değeri
 * @param {string|null} [input.dockerignoreText] Kök .dockerignore (<=8KB) — yalnız bellekte işlenir
 * @param {string[]} [input.loopbackEnvKeys] Değeri localhost/127.0.0.1'e işaret eden bağlantı değişkenlerinin ADLARI
 * @returns {{ findings: object[], blocked: boolean }}
 */
export function evaluateBuildPreflight({ manifest = null, detection, dockerfileText = null, dockerignoreText = null, requirementsText = null, settings, envKeys = [], envPort = null, loopbackEnvKeys = [] } = {}) {
  const findings = [];
  if (!isObject(detection) || !isObject(settings)) return { findings, blocked: false };
  const buildPack = String(settings.buildPack || "nixpacks");
  if (buildPack === "dockercompose") return { findings, blocked: false };
  // Monorepo alt dizini veya özel Dockerfile yolu: kök okuması bu uygulamayı temsil etmez.
  const rootContext = (settings.baseDirectory || "/") === "/";
  if (!rootContext) return { findings, blocked: false };
  const files = new Set(Array.isArray(detection.rootFiles) ? detection.rootFiles : []);
  const listingComplete = files.size > 0 && files.size < MAX_ROOT_FILES;
  const has = (name) => files.has(name);
  const isStatic = settings.isStatic === true;
  const defaultDockerfile = (settings.dockerfileLocation || "/Dockerfile") === "/Dockerfile";
  // Nixpacks başlatma komutunu ortam değişkeninden de alır.
  const startCommand = String(settings.startCommand || "").trim() || (envKeys.includes("NIXPACKS_START_CMD") ? "env" : "");

  // 1) Dockerfile yöntemi seçili ama kökte Dockerfile yok.
  if (buildPack === "dockerfile" && defaultDockerfile && listingComplete && !has("Dockerfile")) {
    if (detection.packageJson || detection.python || detection.composer) {
      findings.push(finding("fix", "dockerfile_missing_use_nixpacks", {
        tr: "Derleme yöntemi Dockerfile ama depoda Dockerfile yok. Proje otomatik derleme (Nixpacks) ile derlenecek şekilde ayarlandı.",
        en: "The build method is Dockerfile but the repository has no Dockerfile. The project was switched to automatic build (Railpack).",
      }, { fix: { field: "buildPack", from: "dockerfile", to: "railpack" }, kb: "configuration" }));
    } else {
      findings.push(finding("block", "dockerfile_missing", {
        tr: "Derleme yöntemi Dockerfile ama depo kökünde Dockerfile bulunamadı. Dockerfile ekleyin ya da Derleme ayarlarından başka bir yöntem seçin.",
        en: "The build method is Dockerfile but there is no Dockerfile in the repository root. Add one, or pick another method in Build settings.",
      }, { kb: "configuration" }));
    }
  }

  const dockerfileInUse = buildPack === "dockerfile" && defaultDockerfile && has("Dockerfile");

  // 2) Dockerfile COPY/ADD satırı depoda olmayan kök dosyaya bakıyor ("COPY failed" / "failed to compute cache key").
  if (dockerfileInUse && listingComplete && typeof dockerfileText === "string") {
    const missing = dockerfileRootCopySources(dockerfileText).filter((name) => !has(name));
    if (missing.length) {
      findings.push(finding("block", "dockerfile_copy_missing", {
        tr: `Dockerfile depoda olmayan dosyayı kopyalıyor: ${missing.slice(0, MAX_LISTED).join(", ")}. Dosyayı commit edin ya da COPY satırını düzeltin.`,
        en: `The Dockerfile copies a file that is not in the repository: ${missing.slice(0, MAX_LISTED).join(", ")}. Commit the file or fix the COPY line.`,
      }, { files: missing.slice(0, MAX_LISTED), kb: "configuration" }));
    }
    // 2b) CMD/ENTRYPOINT "[" ile başlıyor ama geçerli JSON dizi değil: Docker bunu kabuk komutu sayar,
    // konteyner "/bin/sh: [sh,: not found" ile 127 koduyla döner (2026-11 gerçek hata).
    const brokenExec = dockerInstructions(dockerfileText)
      .map((line) => /^(CMD|ENTRYPOINT)\s+(\[.*)$/i.exec(line))
      .filter(Boolean)
      .find((match) => { try { const value = JSON.parse(match[2]); return !Array.isArray(value) || !value.every((item) => typeof item === "string"); } catch { return true; } });
    if (brokenExec) {
      findings.push(finding("block", "dockerfile_cmd_invalid_json", {
        tr: `Dockerfile'daki ${brokenExec[1].toUpperCase()} satırı köşeli parantezle başlıyor ama geçerli bir JSON dizi değil (her öğe çift tırnak içinde olmalı). Docker bunu kabuk komutu sayar ve konteyner "not found" hatasıyla açılmaz. Örnek: ${brokenExec[1].toUpperCase()} ["sh", "-c", "node server.js"]`,
        en: `The ${brokenExec[1].toUpperCase()} line in the Dockerfile starts with a bracket but is not a valid JSON array (every item needs double quotes). Docker treats it as a shell command and the container fails with "not found". Example: ${brokenExec[1].toUpperCase()} ["sh", "-c", "node server.js"]`,
      }, { kb: "missing_start" }));
    }
    // 3) Son aşamada CMD/ENTRYPOINT yok ve temel imajın varsayılanı bir REPL: konteyner hemen çıkar.
    const start = dockerfileStartInfo(dockerfileText);
    if (start && !start.hasStart && REPL_BASE_IMAGES.test(start.baseImage)) {
      findings.push(finding("block", "dockerfile_no_cmd", {
        tr: "Dockerfile'da CMD veya ENTRYPOINT yok; konteyner açılır açılmaz kapanır. Son aşamaya uygulamanızı başlatan bir CMD satırı ekleyin (ör. CMD [\"npm\", \"start\"]).",
        en: "The Dockerfile has no CMD or ENTRYPOINT, so the container exits right after it starts. Add a CMD that starts your app to the final stage (e.g. CMD [\"npm\", \"start\"]).",
      }, { kb: "missing_start" }));
    }
  }

  if ((buildPack === "nixpacks" || buildPack === "railpack") && has("Dockerfile") && listingComplete) {
    findings.push(finding("warn", "dockerfile_ignored", {
      tr: "Depoda Dockerfile var ama otomatik derleme (Railpack) seçili; Dockerfile kullanılmayacak. Dockerfile ile derlemek istiyorsanız Derleme ayarlarından yöntemi değiştirin.",
      en: "The repository has a Dockerfile but automatic build (Railpack) is selected, so the Dockerfile is ignored. Switch the method in Build settings to build with it.",
    }));
  }

  // 4) Node projesi: başlatma komutu. PORT değişkeni varsa port düzeltmesi (5) paneli ona çeker: komut da onu kullanır.
  const effectivePort = Number.isInteger(envPort) && envPort > 0 ? envPort : settings.port;
  const nodeOnly = detection.packageJson && !detection.python && !detection.composer;
  if (NODE_PACKS.has(buildPack) && !isStatic && nodeOnly && isObject(manifest) && !startCommand && listingComplete
    && !START_OVERRIDE_FILES.some(has)) {
    const scripts = isObject(manifest.scripts) ? manifest.scripts : {};
    const hasStart = typeof scripts.start === "string" && scripts.start.trim();
    const hasMain = typeof manifest.main === "string" && manifest.main.trim();
    if (!hasStart && !hasMain && !has("index.js")) {
      const entries = NODE_ENTRY_FILES.filter(has);
      const deps = new Set([...Object.keys(isObject(manifest.dependencies) ? manifest.dependencies : {}), ...Object.keys(isObject(manifest.devDependencies) ? manifest.devDependencies : {})]);
      // Railpack SPA'ları ve kendi ipuçlarını kendisi başlatır: yalnız tek giriş dosyası varsa güvenli düzeltme alır.
      if (buildPack === "railpack" && entries.length !== 1) {
        // bilinçli olarak boş: engel/uyarı yok
      } else if (detection.staticSite || NIXPACKS_SELF_START_DEPS.some((name) => deps.has(name))) {
        findings.push(finding("warn", "static_site_not_static", {
          tr: `Bu proje statik bir site gibi görünüyor ve start betiği yok. Derleme başarısız olursa Derleme ayarlarında "Statik site" seçeneğini açın${detection.publishDirectoryHint ? `, yayın dizini ${detection.publishDirectoryHint}` : ""}.`,
          en: `This looks like a static site with no start script. If the build fails, turn on "Static site" in Build settings${detection.publishDirectoryHint ? ` with publish directory ${detection.publishDirectoryHint}` : ""}.`,
        }, { suggest: { isStatic: true, publishDirectory: detection.publishDirectoryHint ?? null }, kb: "missing_start" }));
      } else {
        const inferred = inferNodeStart({ scripts, deps, entries, port: effectivePort });
        const devOnly = typeof scripts.dev === "string";
        if (inferred) findings.push(...startFixFindings("start_command_inferred", inferred));
        else findings.push(finding("block", "start_command_missing", {
          tr: devOnly
            ? "package.json içinde yalnız \"dev\" betiği var, \"start\" yok. Üretim için bir \"start\" betiği ekleyin ya da Derleme ayarlarında başlatma komutu girin."
            : "package.json içinde \"start\" betiği yok ve başlatılacak dosya bulunamadı. Bir \"start\" betiği ekleyin ya da Derleme ayarlarında başlatma komutu girin.",
          en: devOnly
            ? "package.json only has a \"dev\" script and no \"start\". Add a production \"start\" script or set a start command in Build settings."
            : "package.json has no \"start\" script and no entry file was found. Add a \"start\" script or set a start command in Build settings.",
        }, { kb: "missing_start" }));
      }
    } else if (hasStart && DEV_SERVER.test(String(scripts.start))) {
      const deps = new Set([...Object.keys(isObject(manifest.dependencies) ? manifest.dependencies : {}), ...Object.keys(isObject(manifest.devDependencies) ? manifest.devDependencies : {})]);
      const prod = productionCommandFor(scripts.start, { deps, hasBuildScript: typeof scripts.build === "string" && scripts.build.trim() !== "", port: effectivePort });
      if (prod) findings.push(...startFixFindings("start_command_dev_replaced", { ...prod, reason: { tr: `"start" betiği bir geliştirme sunucusu (${String(scripts.start).trim().slice(0, 60)}) çalıştırıyordu`, en: `the "start" script ran a development server (${String(scripts.start).trim().slice(0, 60)})` } }));
      else findings.push(finding("warn", "start_script_development", {
        tr: "start betiği bir geliştirme sunucusu çalıştırıyor (dev/watch). Üretimde yavaş ve kararsız olabilir; derlenmiş çıktıyı başlatan bir komut kullanın.",
        en: "The start script runs a development server (dev/watch). It can be slow and unstable in production; start the built output instead.",
      }));
    }
  }

  // 5) Port: uygulamanın dinlediği port ile panelde ayarlı port.
  if (!isStatic && Number.isInteger(settings.port)) {
    let target = null;
    let source = null;
    if (Number.isInteger(envPort) && envPort > 0 && envPort <= 65_535) { target = envPort; source = "env_var"; }
    else if (dockerfileInUse && detection.portSource === "dockerfile") { target = detection.portHint; source = "dockerfile"; }
    else if (NODE_PACKS.has(buildPack) && detection.portSource === "package") { target = detection.portHint; source = "start_script"; }
    if (target && target !== settings.port) {
      const where = { env_var: { tr: "PORT ortam değişkeni", en: "the PORT environment variable" }, dockerfile: { tr: "Dockerfile EXPOSE satırı", en: "the Dockerfile EXPOSE line" }, start_script: { tr: "start betiği", en: "the start script" } }[source];
      findings.push(finding("fix", "port_mismatch", {
        tr: `Panelde port ${settings.port}, ama ${where.tr} ${target} diyor. Port ${target} olarak düzeltildi.`,
        en: `The panel port is ${settings.port}, but ${where.en} says ${target}. The port was changed to ${target}.`,
      }, { fix: { field: "port", from: settings.port, to: target }, source, kb: "port" }));
    } else if (!target && Number.isInteger(detection.portHint) && detection.portHint !== settings.port
      && ["env", "framework"].includes(detection.portSource) && !(buildPack === "dockerfile" && !dockerfileInUse)) {
      findings.push(finding("warn", "port_possible_mismatch", {
        tr: `Panelde port ${settings.port}; depodaki ipucu (${detection.portSource === "env" ? detection.portFile || ".env" : "çatı varsayılanı"}) ${detection.portHint} gösteriyor. Uygulamanız hangi portu dinliyorsa Port alanına onu yazın ve 0.0.0.0 üzerinde dinlediğinden emin olun.`,
        en: `The panel port is ${settings.port}; the repository hint (${detection.portSource === "env" ? detection.portFile || ".env" : "framework default"}) suggests ${detection.portHint}. Set the Port field to the port your app listens on and make sure it binds 0.0.0.0.`,
      }, { kb: "port" }));
    }
  }

  // 6) Node sürümü: engines platformun sunmadığı bir sürüm veya alt sürüm istiyor.
  if (NODE_PACKS.has(buildPack) && nodeOnly && !dockerfileInUse) {
    const engine = nodeEngine(manifest);
    if (engine && (!SUPPORTED_NODE_MAJORS.has(engine.major) && engine.major > 22)) {
      findings.push(finding("warn", "node_engine_unsupported", {
        tr: `package.json engines.node "${engine.range}" istiyor; otomatik derlemede Node 20 ve 22 desteklenir. Sürüm aralığını genişletin ya da Dockerfile ile derleyin.`,
        en: `package.json engines.node requires "${engine.range}"; automatic builds support Node 20 and 22. Widen the range or build with a Dockerfile.`,
      }, { kb: "node_version" }));
    }
  }

  // 7) Birden fazla kilit dosyası: paket yöneticisi yanlış seçilebilir.
  if (NODE_PACKS.has(buildPack) && nodeOnly) {
    const locks = LOCKFILES.filter(has);
    if (locks.length > 1) {
      findings.push(finding("warn", "multiple_lockfiles", {
        tr: `Depoda birden fazla kilit dosyası var (${locks.join(", ")}). Yalnız kullandığınız paket yöneticisinin kilit dosyasını bırakın.`,
        en: `The repository has more than one lockfile (${locks.join(", ")}). Keep only the lockfile of the package manager you use.`,
      }, { kb: "dependencies" }));
    }
  }

  // 8) Örnek env dosyasında olup uygulamada tanımlı olmayan değişkenler (yalnız ADLAR).
  if (Array.isArray(detection.envNames) && detection.envNames.length) {
    const defined = new Set(envKeys);
    const ignored = /^(?:PORT|NODE_ENV|HOST|HOSTNAME|DEBUG|LOG_LEVEL|TZ)$/;
    const missing = detection.envNames.filter((name) => !defined.has(name) && !ignored.test(name));
    if (missing.length) {
      findings.push(finding("warn", "env_vars_missing", {
        tr: `${detection.envFile || ".env.example"} dosyasındaki şu değişkenler projede tanımlı değil: ${missing.slice(0, MAX_LISTED).join(", ")}${missing.length > MAX_LISTED ? " …" : ""}. Uygulama bunları zorunlu tutuyorsa Ortam değişkenleri bölümünden ekleyin.`,
        en: `These variables from ${detection.envFile || ".env.example"} are not set on the project: ${missing.slice(0, MAX_LISTED).join(", ")}${missing.length > MAX_LISTED ? " …" : ""}. Add them under Environment variables if the app requires them.`,
      }, { names: missing.slice(0, MAX_LISTED), kb: "configuration" }));
    }
  }

  extraChecks({ findings, manifest, detection, dockerfileText, dockerignoreText, settings, envKeys, loopbackEnvKeys, has, listingComplete, dockerfileInUse, buildPack, isStatic, startCommand, nodeOnly, requirementsText, effectivePort });
  return { findings, blocked: findings.some((item) => item.severity === "block") };
}

/** .dockerignore satırını basit glob'a çevirir (*, ?, ** ve kök "/" öneki). Olumsuzlama (!) çağıran tarafta. */
function dockerignoreMatcher(pattern) {
  const clean = pattern.replace(/^\/+/, "").replace(/\/+$/, "");
  if (!clean) return null;
  const segment = (part) => part.split("**").map((piece) => piece.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]")).join(".*");
  // "**/" sıfır veya daha fazla dizin demektir (Docker/Go filepath.Match genişletmesi).
  const regex = clean.split("**/").map(segment).join("(?:.*/)?");
  return new RegExp(`^${regex}$`);
}

/** Bir kök dosyayı .dockerignore dışarıda bırakıyor mu (son eşleşen kural kazanır, ! geri alır). */
export function dockerignoreExcludes(text, name) {
  if (typeof text !== "string") return false;
  let excluded = false;
  for (const raw of text.split(/\r?\n/).slice(0, 500)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const negated = line.startsWith("!");
    const matcher = dockerignoreMatcher(negated ? line.slice(1).trim() : line);
    if (matcher?.test(name)) excluded = !negated;
  }
  return excluded;
}

const RUN_LINES = (text) => dockerInstructions(text).filter((line) => /^RUN\s/i.test(line)).map((line) => line.replace(/--mount=\S+\s*/g, ""));

/** Gerçek başarısız derlemelerden çıkan ek erken uyarılar (docs/kb/deployvera-build-hatalari.json sınıfları). */
function extraChecks({ findings, manifest, detection, dockerfileText, dockerignoreText, settings, envKeys, loopbackEnvKeys, has, listingComplete, dockerfileInUse, buildPack, isStatic, startCommand, nodeOnly, requirementsText, effectivePort }) {
  const deps = new Set([
    ...Object.keys(isObject(manifest?.dependencies) ? manifest.dependencies : {}),
    ...Object.keys(isObject(manifest?.devDependencies) ? manifest.devDependencies : {}),
  ]);
  const scripts = isObject(manifest?.scripts) ? manifest.scripts : {};

  if (dockerfileInUse && typeof dockerfileText === "string") {
    const runs = RUN_LINES(dockerfileText);
    // .dockerignore, Dockerfile'ın kopyaladığı dosyayı dışarıda bırakıyor ("excluded by .dockerignore").
    if (listingComplete && typeof dockerignoreText === "string") {
      const excluded = dockerfileRootCopySources(dockerfileText).filter((name) => has(name) && dockerignoreExcludes(dockerignoreText, name));
      if (excluded.length) {
        findings.push(finding("block", "dockerignore_excludes_copy", {
          tr: `Dockerfile ${excluded.slice(0, MAX_LISTED).join(", ")} dosyasını kopyalıyor ama .dockerignore bu dosyayı derlemeye almıyor. .dockerignore'dan ilgili satırı çıkarın.`,
          en: `The Dockerfile copies ${excluded.slice(0, MAX_LISTED).join(", ")}, but .dockerignore excludes it from the build. Remove that line from .dockerignore.`,
        }, { files: excluded.slice(0, MAX_LISTED), kb: "configuration" }));
      }
    }
    // npm ci / frozen lockfile ama kilit dosyası yok.
    const lockNeeds = [
      [/\bnpm\s+ci\b/, ["package-lock.json", "npm-shrinkwrap.json"], "npm ci"],
      [/\byarn\s+install\b[^&|;]*--(?:frozen-lockfile|immutable)/, ["yarn.lock"], "yarn --frozen-lockfile"],
      [/\bpnpm\s+(?:install|i)\b[^&|;]*--frozen-lockfile/, ["pnpm-lock.yaml"], "pnpm --frozen-lockfile"],
    ];
    if (listingComplete) {
      for (const [pattern, locks, label] of lockNeeds) {
        if (runs.some((line) => pattern.test(line)) && !locks.some(has)) {
          findings.push(finding("warn", "lockfile_missing_for_install", {
            tr: `Dockerfile "${label}" çalıştırıyor ama depo kökünde ${locks.join(" / ")} yok; bu komut kilit dosyası olmadan durur. Kilit dosyasını commit edin ya da komutu "npm install" yapın.`,
            en: `The Dockerfile runs "${label}" but ${locks.join(" / ")} is not in the repository root; the command stops without a lockfile. Commit the lockfile or use "npm install".`,
          }, { kb: "dependencies" }));
          break;
        }
      }
    }
    // apt-get install, aynı RUN içinde apt-get update olmadan ("Unable to locate package").
    if (runs.some((line) => /\bapt-get\s+install\b/.test(line) && !/\bapt-get\s+update\b/.test(line))) {
      findings.push(finding("warn", "apt_install_without_update", {
        tr: "Dockerfile'da apt-get install, aynı RUN satırında apt-get update olmadan çalışıyor; paket listesi boş olduğu için \"Unable to locate package\" hatası alınabilir. İkisini aynı RUN'da birleştirin: apt-get update && apt-get install -y ...",
        en: "The Dockerfile runs apt-get install without apt-get update in the same RUN, which can fail with \"Unable to locate package\". Combine them: apt-get update && apt-get install -y ...",
      }, { kb: "native_dependency" }));
    }
    // Sabit sistem yolu / mimari üçlüsü denetimi: Debian sürümü veya mimari değişince kırılır.
    if (runs.some((line) => /\btest\s+-[efdsx]\s+\/usr\/(?:lib|share|local\/lib)\//.test(line) || /\/usr\/lib\/(?:x86_64|aarch64)-linux-gnu\//.test(line))) {
      findings.push(finding("warn", "dockerfile_fixed_system_path", {
        tr: "Dockerfile bir RUN satırında sabit bir sistem yolunu denetliyor ya da kullanıyor (ör. test -f /usr/lib/x86_64-linux-gnu/... veya /usr/share/...). Paketler Debian sürümüne ve mimariye göre farklı dizine kurulabilir; bu denetim paket kurulmuş olsa bile derlemeyi durdurur. Yolu \"dpkg -L <paket>\" ile doğrulayın ya da denetimi kaldırın.",
        en: "A RUN line in the Dockerfile checks or uses a fixed system path (e.g. test -f /usr/lib/x86_64-linux-gnu/... or /usr/share/...). Packages may install to a different directory depending on the Debian release and architecture, so this check can stop the build even when the package is installed. Verify the path with \"dpkg -L <package>\" or drop the check.",
      }, { kb: "native_dependency" }));
    }
    // Dockerfile EXPOSE yok, PORT ortam değişkeni de yok: panel portu doğrulanamıyor.
    if (detection.portSource !== "dockerfile" && !envKeys.includes("PORT")) {
      findings.push(finding("warn", "port_unverified", {
        tr: `Dockerfile'da EXPOSE satırı ve projede PORT değişkeni yok; panelde port ${settings.port}. Uygulamanız başka bir portu dinliyorsa konteyner "sağlıksız" görünür. Port alanını uygulamanın dinlediği portla eşleştirin (0.0.0.0 üzerinde).`,
        en: `The Dockerfile has no EXPOSE line and the project has no PORT variable; the panel port is ${settings.port}. If your app listens on another port the container will look unhealthy. Match the Port field to the port your app listens on (on 0.0.0.0).`,
      }, { kb: "port" }));
    }
  }

  // Derleme sırasında veritabanı göçü: derleme ortamı iç veritabanına erişemez (KB database_unreachable).
  const buildScripts = [scripts.build, scripts.prebuild, scripts.postinstall, scripts.postbuild].filter((value) => typeof value === "string").join(" && ");
  const buildRuns = dockerfileInUse && typeof dockerfileText === "string" ? RUN_LINES(dockerfileText).join(" && ") : "";
  if (/\bprisma\s+(?:migrate\s+(?:deploy|dev|reset)|db\s+(?:push|seed))\b|\b(?:knex|sequelize(?:-cli)?|typeorm|drizzle-kit)\s+(?:migrate|migration:run|db:migrate|push)\b|manage\.py\s+migrate\b/.test(`${buildScripts} && ${buildRuns}`)) {
    findings.push(finding("warn", "migration_during_build", {
      tr: "Veritabanı göçü (ör. prisma migrate deploy) derleme adımında çalışıyor. Derleme ortamı projenin veritabanına bağlanamaz; göçü start komutuna taşıyın (ör. \"prisma migrate deploy && node server.js\").",
      en: "A database migration (e.g. prisma migrate deploy) runs during the build. The build environment cannot reach the project's database; move it to the start command (e.g. \"prisma migrate deploy && node server.js\").",
    }, { kb: "database_unreachable" }));
  }

  // Bağlantı değişkeni localhost'a işaret ediyor: konteynerde localhost uygulamanın kendisidir.
  if (loopbackEnvKeys.length) {
    findings.push(finding("warn", "database_url_localhost", {
      tr: `${loopbackEnvKeys.slice(0, MAX_LISTED).join(", ")} localhost/127.0.0.1'e işaret ediyor. Konteynerde localhost uygulamanın kendisidir; Veritabanları ekranındaki iç bağlantı adresini kullanın.`,
      en: `${loopbackEnvKeys.slice(0, MAX_LISTED).join(", ")} points to localhost/127.0.0.1. Inside the container localhost is the app itself; use the internal connection URL from Databases.`,
    }, { names: loopbackEnvKeys.slice(0, MAX_LISTED), kb: "database_unreachable" }));
  }

  // Prisma var ama DATABASE_URL tanımlı değil (env dosyası uyarısından bağımsız: çoğu depoda .env.example yok).
  if ((deps.has("prisma") || deps.has("@prisma/client")) && !envKeys.includes("DATABASE_URL") && !(detection.envNames || []).includes("DATABASE_URL")) {
    findings.push(finding("warn", "database_url_missing", {
      tr: "Proje Prisma kullanıyor ama DATABASE_URL tanımlı değil. Veritabanı oluşturup bağlantı adresini Ortam değişkenleri bölümüne ekleyin.",
      en: "The project uses Prisma but DATABASE_URL is not set. Create a database and add its connection URL under Environment variables.",
    }, { kb: "configuration" }));
  }

  // Statik site modu açık ama proje bir sunucu çatısı kullanıyor.
  const serverFramework = ["next", "nuxt", "express", "fastify", "@nestjs/core", "koa", "hono", "@sveltejs/kit", "@remix-run/node", "@react-router/node"].find((name) => deps.has(name));
  if (isStatic && nodeOnly && serverFramework && !detection.staticSite) {
    findings.push(finding("warn", "static_mode_server_app", {
      tr: `Statik site modu açık ama proje bir sunucu çatısı kullanıyor (${serverFramework}). Statik modda yalnız derleme çıktısı Nginx ile sunulur; sunucu kodu çalışmaz. Gerekirse Derleme ayarlarından statik modu kapatın.`,
      en: `Static site mode is on but the project uses a server framework (${serverFramework}). In static mode only the build output is served by Nginx; server code does not run. Turn static mode off in Build settings if needed.`,
    }, { kb: "missing_start" }));
  }

  // Statik site: yayın dizini, aracın bilinen çıktı dizinine uymuyor (ör. Create React App -> /build).
  if (isStatic && detection.publishDirectoryHint && settings.publishDirectory && detection.publishDirectoryHint !== settings.publishDirectory) {
    findings.push(finding("fix", "publish_directory_mismatch", {
      tr: `Yayın dizini ${settings.publishDirectory}, ama derleme aracı çıktıyı ${detection.publishDirectoryHint} dizinine yazıyor. Yayın dizini ${detection.publishDirectoryHint} olarak düzeltildi.`,
      en: `The publish directory is ${settings.publishDirectory}, but the build tool writes to ${detection.publishDirectoryHint}. The publish directory was changed to ${detection.publishDirectoryHint}.`,
    }, { fix: { field: "publishDirectory", from: settings.publishDirectory, to: detection.publishDirectoryHint }, kb: "configuration" }));
  }

  // Node 22'nin belirli bir alt sürümü isteniyor (ör. >=22.12): otomatik derleme bunu garanti etmez.
  if (buildPack === "nixpacks" && nodeOnly && !dockerfileInUse) {
    const engine = nodeEngine(manifest);
    if (engine && SUPPORTED_NODE_MAJORS.has(engine.major) && engine.minor > 0) {
      findings.push(finding("warn", "node_engine_minor", {
        tr: `package.json engines.node "${engine.range}" belirli bir alt sürüm istiyor. Otomatik derleme Node ${engine.major} verir ama alt sürümü garanti etmez; "Unsupported engine" hatası alırsanız aralığı ">=${engine.major}" yapın ya da Dockerfile'da node:${engine.major} imajını kullanın.`,
        en: `package.json engines.node "${engine.range}" requires a specific minor version. Automatic builds provide Node ${engine.major} but not a specific minor; if you get "Unsupported engine", widen it to ">=${engine.major}" or use the node:${engine.major} image in a Dockerfile.`,
      }, { kb: "node_version" }));
    }
  }

  // Python (Nixpacks): başlatma yolu yok.
  if (buildPack === "nixpacks" && !isStatic && detection.python && !detection.packageJson && !startCommand && listingComplete
    && !START_OVERRIDE_FILES.some(has) && !has("main.py") && !has("manage.py")) {
    const command = inferPythonStart({ requirementsText, has, port: effectivePort });
    if (command) {
      findings.push(finding("fix", "python_start_inferred", {
        tr: `Başlatma komutunu otomatik seçtik: "${command}" (requirements.txt ve kökteki giriş dosyası). Başka bir komut isterseniz Derleme ayarlarından girin; girdiğiniz komutu biz değiştirmeyiz.`,
        en: `We picked the start command automatically: "${command}" (requirements.txt and the entry file in the root). To use another command, set it in Build settings; we never change a command you set.`,
      }, { fix: { field: "startCommand", from: "", to: command }, kb: "missing_start" }));
      return;
    }
    findings.push(finding("warn", "python_start_missing", {
      tr: "Python projesinde Procfile, main.py veya başlatma komutu yok; otomatik derleme uygulamayı nasıl başlatacağını bilemeyebilir. Derleme ayarlarında başlatma komutu girin (ör. \"gunicorn app:app --bind 0.0.0.0:$PORT\").",
      en: "The Python project has no Procfile, main.py or start command, so the automatic build may not know how to start it. Set a start command in Build settings (e.g. \"gunicorn app:app --bind 0.0.0.0:$PORT\").",
    }, { kb: "missing_start" }));
  }
}

/** Panel/API'ye dönen güvenli özet (mesaj + kod + düzeltme). */
export function preflightSummary(result, { applied = [], mode = "enforce", checkedAt = new Date().toISOString() } = {}) {
  const findings = (result?.findings ?? []).map((item) => ({
    code: item.code,
    severity: item.severity,
    message: item.message,
    ...(item.fix ? { fix: item.fix, applied: applied.includes(item.code) } : {}),
    ...(item.suggest ? { suggest: item.suggest } : {}),
  }));
  return { checkedAt, mode, blocked: Boolean(result?.blocked) && mode === "enforce", findings };
}

// Başlangıçta eksik olduğu bildirilen ortam değişkeni adları (log yalnız bellekte işlenir; dönen yalnız ADLAR).
const MISSING_ENV_PATTERNS = [
  /\b([A-Z][A-Z0-9_]{2,63}): (?:Invalid input: expected string, received undefined|Required)\b/g,
  /\b([A-Z][A-Z0-9_]{2,63}) (?:tan[ıi]ml[ıi] de[ğg]il|is not (?:set|defined)|is required|must be (?:set|defined|provided))\b/g,
  /Missing (?:required )?env(?:ironment)?(?: var(?:iable)?)?s?:?\s+([A-Z][A-Z0-9_]{2,63})\b/gi,
  /Eksik ortam de\S*kenleri:\s*([A-Z0-9_, ]{3,400})/g,
];
// Kabuk/sistem değişkenleri: uygulama ayarı değildir, panelden eklenmesi önerilmez. Ör. derleme
// sırasında apt'nin "debconf: (TERM is not set, so the dialog frontend is not usable.)" satırı
// "X is not set" kalıbına uyuyordu ve TERM eksik sanılıyordu (2026-11-25).
const SYSTEM_ENV_NAMES = new Set([
  "TERM", "PATH", "HOME", "HOSTNAME", "PWD", "OLDPWD", "SHELL", "SHLVL", "USER", "LOGNAME", "LANG", "LANGUAGE",
  "LC_ALL", "LC_CTYPE", "TZ", "TMPDIR", "DISPLAY", "EDITOR", "PAGER", "DEBIAN_FRONTEND", "DEBCONF_FRONTEND",
  "COLUMNS", "LINES", "MAIL", "XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME",
]);
// Paket yöneticisi / terminal araçlarının kendi uyarıları: uygulamanın eksik değişken bildirimi değildir.
const TOOLING_NOISE_LINE = /\b(?:debconf|dpkg-preconfigure|apt-(?:get|utils)|tput|perl: warning|setlocale)\b/i;

export function missingEnvNamesFromLog(text) {
  const names = new Set();
  const lines = String(text || "").slice(-200_000).split("\n").filter((line) => !TOOLING_NOISE_LINE.test(line));
  const source = lines.join("\n");
  for (const pattern of MISSING_ENV_PATTERNS) {
    for (const match of source.matchAll(pattern)) {
      for (const name of match[1].split(/[,\s]+/)) {
        if (/^[A-Z][A-Z0-9_]{2,63}$/.test(name) && !SYSTEM_ENV_NAMES.has(name)) names.add(name);
      }
    }
  }
  return [...names].slice(0, MAX_LISTED);
}

/**
 * PORT (veya APP_PORT, SERVER_PORT...) tanımlı ama boş. Docker boş değeri de geçirir; Dockerfile'daki
 * `ENV PORT=7860` ezilir ve `--port ${PORT}` gibi komutlar bozulur (demo-app: uvicorn
 * "'--workers' is not a valid integer"). Değer okunmaz, yalnız ADLAR ve panel portu kullanılır.
 */
export function evaluateBlankPortEnv({ blankPortKeys = [], port = null } = {}) {
  if (!blankPortKeys.length) return [];
  const names = blankPortKeys.slice(0, MAX_LISTED);
  const portText = Number.isInteger(Number(port)) && Number(port) > 0 ? String(Number(port)) : null;
  const suggestion = portText
    ? { tr: `Değerini ${portText} yapın ya da değişkeni silin.`, en: `Set it to ${portText} or delete the variable.` }
    : { tr: "Değerini uygulamanın dinlediği port yapın ya da değişkeni silin.", en: "Set it to the port your app listens on or delete the variable." };
  return [finding("warn", "port_env_empty", {
    tr: `${names.join(", ")} tanımlı ama değeri boş. Boş değer konteynere de geçer ve Dockerfile'daki varsayılanı ezer; "--port \${PORT}" gibi başlatma komutları bozulur. ${suggestion.tr}`,
    en: `${names.join(", ")} is set but empty. The empty value is passed to the container and overrides the Dockerfile default, which breaks start commands such as "--port \${PORT}". ${suggestion.en}`,
  }, { names, kb: "port" })];
}

// Değişiklik yapılmadan tekrarlanırsa aynı sonucu verecek (geçici olmayan) hata sınıfları.
const REPEATABLE = new Set(["compile", "missing_start", "missing_module", "startup_error", "configuration", "node_version", "dependencies"]);
const CLASS_LABEL = {
  compile: { tr: "kod/derleme hatası", en: "a code/compile error" },
  missing_start: { tr: "başlatma komutu sorunu", en: "a start command problem" },
  missing_module: { tr: "eksik dosya veya bağımlılık", en: "a missing file or dependency" },
  startup_error: { tr: "uygulamanın açılışta hata vermesi", en: "the app throwing an error on start" },
  configuration: { tr: "eksik veya hatalı yapılandırma", en: "missing or invalid configuration" },
  node_version: { tr: "Node sürümü uyumsuzluğu", en: "a Node version mismatch" },
  dependencies: { tr: "bağımlılık/kilit dosyası sorunu", en: "a dependency/lockfile problem" },
};

/**
 * Son derleme başarısızsa ve hiçbir şey değişmediyse aynı hatayı önceden söyler.
 * @param {object} input
 * @param {{status:string, commit?:string}|null} input.latest   Coolify'daki son biten derleme
 * @param {string} input.diagnosisCode   buildFailureDiagnosis(son derleme logu).code
 * @param {string[]} input.missingEnv    O logda eksik denilen değişken ADLARI
 * @param {string|null} input.currentSha Şimdi derlenecek commit (risk kapısından)
 * @param {string[]} input.envKeys       Şu an tanımlı değişken adları
 * @param {boolean} input.unchanged      Ayarlar ve değişken değerleri, o derlemedeki ön kontrolden beri aynı mı
 */
export function evaluateRepeatFailure({ latest, diagnosisCode, missingEnv = [], currentSha = null, envKeys = [], unchanged = false } = {}) {
  if (!latest || !["failed", "error"].includes(String(latest.status).toLowerCase())) return [];
  const commit = String(latest.commit || "");
  const sameCommit = Boolean(currentSha && commit && commit !== "HEAD" && (currentSha.startsWith(commit) || commit.startsWith(currentSha)));
  const stillMissing = missingEnv.filter((name) => !envKeys.includes(name));
  if (stillMissing.length) {
    return [finding(sameCommit ? "block" : "warn", "repeat_missing_env", {
      tr: `Son derleme, uygulama ${stillMissing.join(", ")} değişkenini bulamadığı için başarısız oldu ve bu değişken hâlâ tanımlı değil. Ortam değişkenleri bölümünden ekleyip yeniden dağıtın.`,
      en: `The last build failed because the app could not find ${stillMissing.join(", ")}, and it is still not set. Add it under Environment variables and redeploy.`,
    }, { names: stillMissing, kb: "configuration" })];
  }
  // Logda adı geçen eksik değişkenlerin hepsi artık tanımlı: neden giderilmiş sayılır.
  if (missingEnv.length) return [];
  if (!REPEATABLE.has(diagnosisCode) || !sameCommit) return [];
  const label = CLASS_LABEL[diagnosisCode];
  return [finding(unchanged ? "block" : "warn", "repeat_failure", {
    tr: `Bu commit son derlemede ${label.tr} nedeniyle başarısız oldu${unchanged ? " ve o zamandan beri ayarlar ile ortam değişkenleri değişmedi" : ""}. Değişiklik yapmadan tekrar denemek aynı sonucu verir; derleme günlüğündeki ilk hatayı düzeltip yeni commit gönderin veya ayarı değiştirin.`,
    en: `This commit failed in the last build because of ${label.en}${unchanged ? ", and the settings and environment variables have not changed since" : ""}. Retrying without changes gives the same result; fix the first error in the build log and push a new commit, or change the setting.`,
  }, { kb: diagnosisCode })];
}

// Son başarısız derlemenin günlüğünden öğrenilen, koda dokunmayan güvenli düzeltmeler (yalnız Nixpacks/Railpack:
// kurulum komutu bizim ayarımızdır; Dockerfile kullanıcının dosyasıdır, ona dokunulmaz).
const LEARNED_FIXES = [
  {
    code: "npm_lockfile_out_of_sync",
    pattern: /`?npm ci`? can only install packages when your package\.json and package-lock\.json[\s\S]{0,80}in sync|npm (?:ERR!|error) code EUSAGE[\s\S]{0,400}Missing: \S+ from lock file/i,
    to: "npm install",
    manualTr: "Son derleme, package-lock.json dosyası package.json ile uyumsuz olduğu için durdu (npm ci). Yerelde `npm install` çalıştırıp güncellenen package-lock.json'u commit edin; Dockerfile'ınızda `npm ci` yerine `npm install` kullanmak geçici çözümdür.",
    manualEn: "The last build stopped because package-lock.json is out of sync with package.json (npm ci). Run `npm install` locally and commit the updated package-lock.json; using `npm install` instead of `npm ci` in your Dockerfile is a stopgap.",
    tr: "Son derleme, package-lock.json dosyası package.json ile uyumsuz olduğu için durdu (npm ci). Bu derlemede bağımlılıkları \"npm install\" ile kurduk. Kalıcı çözüm: projede npm install çalıştırıp güncel package-lock.json'u commit edin.",
    en: "The last build stopped because package-lock.json is out of sync with package.json (npm ci). This build installs dependencies with \"npm install\". For a lasting fix, run npm install and commit the updated package-lock.json.",
  },
  {
    code: "npm_lockfile_missing",
    pattern: /`?npm ci`? command can only install with an existing package-lock\.json/i,
    to: "npm install",
    manualTr: "Son derleme, depoda package-lock.json olmadığı için durdu (npm ci). Yerelde `npm install` çalıştırıp oluşan package-lock.json'u commit edin; Dockerfile'ınızda `npm ci` yerine `npm install` kullanmak geçici çözümdür.",
    manualEn: "The last build stopped because the repository has no package-lock.json (npm ci). Run `npm install` locally and commit the generated package-lock.json; using `npm install` instead of `npm ci` in your Dockerfile is a stopgap.",
    tr: "Son derleme, depoda package-lock.json olmadığı için durdu (npm ci). Bu derlemede bağımlılıkları \"npm install\" ile kurduk. Daha hızlı ve tekrarlanabilir derleme için package-lock.json'u commit edin.",
    en: "The last build stopped because the repository has no package-lock.json (npm ci). This build installs dependencies with \"npm install\". Commit package-lock.json for faster, repeatable builds.",
  },
  {
    code: "pnpm_lockfile_outdated",
    pattern: /ERR_PNPM_OUTDATED_LOCKFILE/,
    to: "pnpm install --no-frozen-lockfile",
    manualTr: "Son derleme, pnpm-lock.yaml package.json ile uyumsuz olduğu için durdu. Yerelde `pnpm install` çalıştırıp güncel pnpm-lock.yaml'ı commit edin.",
    manualEn: "The last build stopped because pnpm-lock.yaml is out of sync with package.json. Run `pnpm install` locally and commit the updated pnpm-lock.yaml.",
    tr: "Son derleme, pnpm-lock.yaml package.json ile uyumsuz olduğu için durdu. Bu derlemede kilit dosyasını güncelleyerek kurduk. Kalıcı çözüm: pnpm install çalıştırıp güncel pnpm-lock.yaml'ı commit edin.",
    en: "The last build stopped because pnpm-lock.yaml is out of sync with package.json. This build updates the lockfile while installing. For a lasting fix, run pnpm install and commit the updated pnpm-lock.yaml.",
  },
];

/**
 * @param {object} input
 * @param {string} input.logText   Son başarısız derlemenin günlük metni (yalnız bellekte)
 * @param {object} input.settings  applicationBuildSettings + installCommand
 * @returns {object[]} "fix" bulguları (en fazla bir tane)
 */
export function evaluateLearnedFixes({ logText = "", settings = {}, envKeys = [] } = {}) {
  // Bağımlılık güvenlik yaması uygulanmış imaj açılmadı (sağlık/başlatma): yamasız yeniden derle (fail-open).
  if (dependencyPatchResult(logText)?.app > 0) {
    return [finding("fix", "dependency_patch_rolled_back", {
      tr: "Son yayında npm paketlerine uyguladığımız güvenlik yamasından sonra uygulama açılmadı. Yamasız sürümle yeniden derledik ve bu projede bağımlılık yamasını kapattık. Yeniden açmak için proje ayarlarından “Otomatik güvenlik yamaları” anahtarını açın.",
      en: "After the security patch we applied to npm packages in the last release, the app did not start. We rebuilt without the patch and turned dependency patching off for this project. To turn it back on, switch on “Automatic security patches” in the project settings.",
    }, { fix: { field: "dependencyPatch", from: "on", to: "off" }, kb: "dependencies", learned: true })];
  }
  // Ortam kaynaklı hatalar (Node sürümü, PEP 668, NODE_ENV): kurulum komutundan bağımsız, günlükten türetilir.
  const envFix = evaluateEnvFixes({ logText, settings, envKeys });
  if (envFix) return [envFix];
  const rule = LEARNED_FIXES.find((item) => item.pattern.test(String(logText)));
  if (!rule) return [];
  // Dockerfile veya elle yazılmış kurulum komutu kullanıcıya aittir: dokunmadan tam çözümü söyleriz.
  if (!NODE_PACKS.has(String(settings.buildPack || "")) || String(settings.installCommand || "").trim()) {
    return [finding("warn", `${rule.code}_manual`, { tr: rule.manualTr, en: rule.manualEn }, { kb: "dependencies", learned: true })];
  }
  return [finding("fix", rule.code, { tr: rule.tr, en: rule.en }, { fix: { field: "installCommand", from: "", to: rule.to }, kb: "dependencies", learned: true })];
}

/**
 * Derleme günlüğündeki tek görünür OS/bağımlılık yaması satırı (coolify-patches/os-package-update.py):
 * "DeployVera: OS package update: ...; upgraded=18 policy=revision os=16 runtime=0 app=2 vulns_fixed=2; result=applied".
 * Etiket yalnız result=applied iken yeni imaja taşınır; başka durumda null.
 */
export function dependencyPatchResult(logText) {
  const lines = String(logText || "").match(/DeployVera: OS package update: [^\n]*/g) || [];
  const line = lines.reverse().find((item) => /\bresult=applied\b/.test(item) && /\bupgraded=\d+/.test(item));
  if (!line) return null;
  const num = (key) => Number(new RegExp(`\\b${key}=(\\d{1,6})\\b`).exec(line)?.[1] ?? 0);
  return { os: num("os"), runtime: num("runtime"), app: num("app"), vulnsFixed: num("vulns_fixed") };
}
