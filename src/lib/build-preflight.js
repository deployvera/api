// Derleme öncesi ön kontrol (build preflight). SAF modül: ağ, dosya sistemi, LLM yok.
// Girdi: depo kökünden zaten okunmuş sınırlı veriler (repository-detection.js) + uygulamanın
// mevcut derleme ayarları. Çıktı: bulgu listesi. Hiçbir dosya içeriği veya ortam değeri döndürülmez;
// yalnız türetilmiş kodlar, dosya adları, port/sürüm sayıları ve değişken ADLARI.
//
// Önem dereceleri:
//   block — yüksek güven: bu ayarlarla derleme/çalıştırma kesin başarısız olur (docs/kb build-hatalari).
//   fix   — güvenli otomatik düzeltme: `fix` alanındaki ayar uygulanırsa sorun ortadan kalkar.
//   warn  — olası sorun; derleme engellenmez.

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
 * @returns {{ findings: object[], blocked: boolean }}
 */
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
    // 3) Son aşamada CMD/ENTRYPOINT yok ve temel imajın varsayılanı bir REPL: konteyner hemen çıkar.
    const start = dockerfileStartInfo(dockerfileText);
    if (start && !start.hasStart && REPL_BASE_IMAGES.test(start.baseImage)) {
      findings.push(finding("block", "dockerfile_no_cmd", {
        tr: "Dockerfile'da CMD veya ENTRYPOINT yok; konteyner açılır açılmaz kapanır. Son aşamaya uygulamanızı başlatan bir CMD satırı ekleyin (ör. CMD [\"npm\", \"start\"]).",
        en: "The Dockerfile has no CMD or ENTRYPOINT, so the container exits right after it starts. Add a CMD that starts your app to the final stage (e.g. CMD [\"npm\", \"start\"]).",
      }, { kb: "missing_start" }));
    }
  }

    findings.push(finding("warn", "dockerfile_ignored", {
    }));
  }

  const nodeOnly = detection.packageJson && !detection.python && !detection.composer;
    && !START_OVERRIDE_FILES.some(has)) {
    const scripts = isObject(manifest.scripts) ? manifest.scripts : {};
    const hasStart = typeof scripts.start === "string" && scripts.start.trim();
    const hasMain = typeof manifest.main === "string" && manifest.main.trim();
    if (!hasStart && !hasMain && !has("index.js")) {
      const entries = NODE_ENTRY_FILES.filter(has);
      const deps = new Set([...Object.keys(isObject(manifest.dependencies) ? manifest.dependencies : {}), ...Object.keys(isObject(manifest.devDependencies) ? manifest.devDependencies : {})]);
        findings.push(finding("warn", "static_site_not_static", {
          tr: `Bu proje statik bir site gibi görünüyor ve start betiği yok. Derleme başarısız olursa Derleme ayarlarında "Statik site" seçeneğini açın${detection.publishDirectoryHint ? `, yayın dizini ${detection.publishDirectoryHint}` : ""}.`,
          en: `This looks like a static site with no start script. If the build fails, turn on "Static site" in Build settings${detection.publishDirectoryHint ? ` with publish directory ${detection.publishDirectoryHint}` : ""}.`,
        }, { suggest: { isStatic: true, publishDirectory: detection.publishDirectoryHint ?? null }, kb: "missing_start" }));
      } else {
        const devOnly = typeof scripts.dev === "string";
          tr: devOnly
            ? "package.json içinde yalnız \"dev\" betiği var, \"start\" yok. Üretim için bir \"start\" betiği ekleyin ya da Derleme ayarlarında başlatma komutu girin."
            : "package.json içinde \"start\" betiği yok ve başlatılacak dosya bulunamadı. Bir \"start\" betiği ekleyin ya da Derleme ayarlarında başlatma komutu girin.",
          en: devOnly
            ? "package.json only has a \"dev\" script and no \"start\". Add a production \"start\" script or set a start command in Build settings."
            : "package.json has no \"start\" script and no entry file was found. Add a \"start\" script or set a start command in Build settings.",
        }, { kb: "missing_start" }));
      }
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

  return { findings, blocked: findings.some((item) => item.severity === "block") };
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
