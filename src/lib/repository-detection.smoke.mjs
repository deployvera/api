import assert from "node:assert/strict";
import {
  detectDeployment, gatherDetectionInputs, heavyBuildSignals, minimumVersionFromRange, parseDockerfilePort, sanitizeEntryName,
} from "./repository-detection.js";

const files = (...names) => names.map((name) => ({ name, type: "file" }));
const detect = (input = {}) => detectDeployment({ entries: [], ...input });
const emptyHints = { node: null, python: null, php: null };

// --- Boş / tanınmayan kök ---
{
  const d = detect();
  assert.equal(d.recommended, null);
  assert.equal(d.staticSite, false);
  assert.equal(d.composeIgnored, false);
  assert.deepEqual(d.rootFiles, []);
  assert.deepEqual(d.versionHints, emptyHints);
  assert.equal(d.portHint, null);
  assert.equal(d.publishDirectoryHint, null);
  for (const key of ["dockerfile", "dockerCompose", "packageJson", "composer", "python", "staticIndex"]) assert.equal(d[key], false, key);
  assert.equal(detectDeployment({}).recommended, null);
  assert.equal(detectDeployment().recommended, null);
  assert.equal(detect({ entries: files("README.md", "LICENSE") }).recommended, null);
}

// --- Dockerfile ---
{
  const d = detect({ entries: files("Dockerfile", "README.md") });
  assert.equal(d.dockerfile, true);
  assert.equal(d.recommended, "dockerfile");
  assert.equal(d.composeIgnored, false);
  // Yalnız tam "Dockerfile" adı; büyük/küçük harf duyarlı.
  assert.equal(detect({ entries: files("dockerfile") }).dockerfile, false);
  assert.equal(detect({ entries: files("DOCKERFILE") }).dockerfile, false);
  assert.equal(detect({ entries: files("Dockerfile.prod") }).dockerfile, false);
  // Dizin ya da symlink Dockerfile sayılmaz.
  assert.equal(detect({ entries: [{ name: "Dockerfile", type: "dir" }] }).dockerfile, false);
  assert.equal(detect({ entries: [{ name: "Dockerfile", type: "symlink" }] }).dockerfile, false);
  assert.equal(detect({ entries: [{ name: "Dockerfile", type: "submodule" }] }).dockerfile, false);
  // Düz string girişleri dosya sayılır.
  assert.equal(detect({ entries: ["Dockerfile"] }).dockerfile, true);
}

// --- Dockerfile + compose ---
{
  const d = detect({ entries: files("Dockerfile", "docker-compose.yml") });
  assert.equal(d.recommended, "dockerfile");
  assert.equal(d.dockerCompose, true);
  assert.equal(d.composeIgnored, true);
}

// --- Compose varyantları ---
for (const name of ["docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml"]) {
  assert.equal(detect({ entries: files(name) }).dockerCompose, true, name);
}
for (const name of ["docker-compose.override.yml", "Compose.yml", "docker-compose.json"]) {
  assert.equal(detect({ entries: files(name) }).dockerCompose, false, name);
}

// --- compose + package.json / composer / python ---
{
  const withPkg = detect({ entries: files("docker-compose.yml", "package.json"), manifest: { name: "x" } });
  assert.equal(withPkg.recommended, "nixpacks");
  assert.equal(withPkg.composeIgnored, true);
  assert.equal(detect({ entries: files("compose.yaml", "composer.json") }).recommended, "nixpacks");
  assert.equal(detect({ entries: files("compose.yaml", "requirements.txt") }).recommended, "nixpacks");
  // compose + package.json olan vite uygulaması da nixpacks (compose kuralı önce gelir)
  const viteCompose = detect({ entries: files("docker-compose.yml", "package.json"), manifest: { scripts: { build: "vite build" }, devDependencies: { vite: "^5" } } });
  assert.equal(viteCompose.recommended, "nixpacks");
}

// --- Yalnız compose ---
{
  const d = detect({ entries: files("docker-compose.yml") });
  assert.equal(d.recommended, null);
  assert.equal(d.composeIgnored, true);
  // compose + yalnız index.html: tanınmayan, nixpacks önerilmez
  assert.equal(detect({ entries: files("compose.yml", "index.html") }).recommended, null);
}

// --- Yalnız statik index.html ---
{
  const d = detect({ entries: files("index.html", "style.css") });
  assert.equal(d.staticIndex, true);
  assert.equal(d.staticSite, true);
  assert.equal(d.recommended, "static");
  assert.equal(d.publishDirectoryHint, null);
  // package.json / composer / python / Dockerfile varsa (a) uygulanmaz
  assert.equal(detect({ entries: files("index.html", "package.json") }).staticSite, false);
  assert.equal(detect({ entries: files("index.html", "composer.json") }).staticSite, false);
  assert.equal(detect({ entries: files("index.html", "requirements.txt") }).staticSite, false);
  assert.equal(detect({ entries: files("index.html", "pyproject.toml") }).staticSite, false);
  assert.equal(detect({ entries: files("index.html", "Pipfile") }).staticSite, false);
  const docker = detect({ entries: files("index.html", "Dockerfile") });
  assert.equal(docker.staticSite, false);
  assert.equal(docker.recommended, "dockerfile");
  assert.equal(detect({ entries: files("index.html", "package.json") }).recommended, "nixpacks");
  // index.html dizinse statik değil
  assert.equal(detect({ entries: [{ name: "index.html", type: "dir" }] }).staticIndex, false);
}

// --- Vite uygulaması ---
{
  const d = detect({
    entries: files("package.json", "vite.config.ts", "index.html"),
    manifest: { scripts: { build: "vite build", dev: "vite" }, devDependencies: { vite: "^5.0.0" }, dependencies: { react: "^18" } },
  });
  assert.equal(d.packageJson, true);
  assert.equal(d.staticSite, true);
  assert.equal(d.recommended, "static");
  assert.equal(d.publishDirectoryHint, "/dist");
}

// --- Diğer statik araçlar ve yayın klasörü ipuçları ---
for (const [dep, hint] of [["astro", "/dist"], ["react-scripts", "/build"], ["@docusaurus/core", "/build"], ["gatsby", "/public"], ["@vue/cli-service", "/dist"], ["vite", "/dist"]]) {
  const d = detect({ entries: files("package.json"), manifest: { scripts: { build: "x" }, dependencies: { [dep]: "1" } } });
  assert.equal(d.staticSite, true, dep);
  assert.equal(d.publishDirectoryHint, hint, dep);
}
for (const dep of ["@11ty/eleventy", "vitepress", "vuepress"]) {
  const d = detect({ entries: files("package.json"), manifest: { scripts: { build: "x" }, devDependencies: { [dep]: "1" } } });
  assert.equal(d.staticSite, true, dep);
  assert.equal(d.recommended, "static", dep);
  assert.equal(d.publishDirectoryHint, null, dep);
}
// build betiği yoksa statik değil
{
  const d = detect({ entries: files("package.json"), manifest: { scripts: { dev: "vite" }, devDependencies: { vite: "5" } } });
  assert.equal(d.staticSite, false);
  assert.equal(d.recommended, "nixpacks");
  assert.equal(d.publishDirectoryHint, null);
  assert.equal(detect({ entries: files("package.json"), manifest: { scripts: { build: "  " }, devDependencies: { vite: "5" } } }).staticSite, false);
}
// birbiriyle çelişen yayın klasörü ipuçları: bilinmiyor
{
  const d = detect({ entries: files("package.json"), manifest: { scripts: { build: "x" }, dependencies: { vite: "5", gatsby: "5" } } });
  assert.equal(d.staticSite, true);
  assert.equal(d.publishDirectoryHint, null);
}

// --- Sunucu çatısı olan uygulamalar statik değil ---
for (const dep of ["next", "nuxt", "express", "fastify", "koa", "hono", "@nestjs/core", "@remix-run/node", "@remix-run/react", "@sveltejs/kit", "react-router", "react-router-dom-no", "@react-router/node", "@react-router/dev", "@astrojs/node"]) {
  if (dep === "react-router-dom-no") continue;
  const d = detect({ entries: files("package.json"), manifest: { scripts: { build: "x" }, dependencies: { vite: "5", [dep]: "1" } } });
  assert.equal(d.staticSite, false, dep);
  assert.equal(d.recommended, "nixpacks", dep);
  assert.equal(d.publishDirectoryHint, null, dep);
}
// devDependencies içindeki çatı da sayılır
assert.equal(detect({ entries: files("package.json"), manifest: { scripts: { build: "x" }, dependencies: { vite: "5" }, devDependencies: { express: "5" } } }).staticSite, false);
// react-router-dom (istemci yönlendirici) SSR değildir; yine de yalnız tam ad eşleşir
assert.equal(detect({ entries: files("package.json"), manifest: { scripts: { build: "x" }, dependencies: { vite: "5", "react-router-dom": "6" } } }).staticSite, true);

// --- Next uygulaması ---
{
  const d = detect({ entries: files("package.json", "next.config.js"), manifest: { scripts: { build: "next build", start: "next start" }, dependencies: { next: "15", react: "19" } } });
  assert.equal(d.staticSite, false);
  assert.equal(d.recommended, "nixpacks");
}

// --- Express uygulaması ---
{
  const d = detect({ entries: files("package.json", "server.js"), manifest: { scripts: { start: "node server.js" }, dependencies: { express: "^5" } } });
  assert.equal(d.staticSite, false);
  assert.equal(d.recommended, "nixpacks");
}

// --- Laravel/PHP + vite: composer varken statik sayılmaz ---
{
  const d = detect({
    entries: files("package.json", "composer.json", "artisan"),
    manifest: { scripts: { build: "vite build" }, devDependencies: { vite: "^5" } },
    composer: { require: { php: "^8.3", "laravel/framework": "^11" } },
  });
  assert.equal(d.staticSite, false);
  assert.equal(d.composer, true);
  assert.equal(d.recommended, "nixpacks");
  assert.equal(d.versionHints.php, "8.3");
}
// python + vite
assert.equal(detect({ entries: files("package.json", "requirements.txt"), manifest: { scripts: { build: "x" }, devDependencies: { vite: "5" } } }).staticSite, false);

// --- PHP composer sürümleri ---
{
  const php = (range) => detect({ entries: files("composer.json"), composer: { require: { php: range } } }).versionHints.php;
  assert.equal(php("^8.3"), "8.3");
  assert.equal(php("^8.2"), "8.2");
  assert.equal(php("~8.4.0"), "8.4");
  assert.equal(php("8.3.*"), "8.3");
  assert.equal(php("8.3.1"), "8.3");
  assert.equal(php("8.4"), "8.4");
  assert.equal(php(">=8.2"), "8.2");
  assert.equal(php(">=8.1"), null);
  assert.equal(php("^8.1"), null);
  assert.equal(php("^8"), null);
  assert.equal(php(">=8"), null);
  assert.equal(php("^7.4 || ^8.0"), null);
  assert.equal(php("^8.2 || ^8.3"), "8.2");
  assert.equal(php("^8.3 | ^8.4"), "8.3");
  assert.equal(php(">=8.2 <8.4"), "8.2");
  assert.equal(php(">=8.2,<8.4"), "8.2");
  assert.equal(php("<8.4"), null);
  assert.equal(php("*"), null);
  assert.equal(php("^9.0"), null);
  assert.equal(php("^8.5"), null);
  assert.equal(php(">8.2"), null);
  assert.equal(php(8.3), null);
  assert.equal(php(null), null);
  assert.equal(php({}), null);
  assert.equal(php("x".repeat(10_000)), null);
  const noRequire = detect({ entries: files("composer.json"), composer: {} });
  assert.deepEqual(noRequire.versionHints, emptyHints);
  assert.equal(noRequire.recommended, "nixpacks");
  assert.deepEqual(detect({ entries: files("composer.json"), composer: [] }).versionHints, emptyHints);
  assert.deepEqual(detect({ entries: files("composer.json"), composer: "x" }).versionHints, emptyHints);
  // composer.json listede yoksa içerik yok sayılır
  assert.equal(detect({ entries: [], composer: { require: { php: "^8.3" } } }).versionHints.php, null);
}

// --- Python ---
{
  const d = detect({ entries: files("requirements.txt") });
  assert.equal(d.python, true);
  assert.equal(d.recommended, "nixpacks");
  assert.equal(detect({ entries: files("pyproject.toml") }).python, true);
  assert.equal(detect({ entries: files("Pipfile") }).python, true);
  assert.equal(detect({ entries: files("setup.py") }).python, false);
  const hint = (file) => detect({ entries: files("requirements.txt", file?.name || "x"), pythonVersionFile: file }).versionHints.python;
  assert.equal(hint({ name: ".python-version", text: "3.12.4\n" }), "3.12");
  assert.equal(hint({ name: ".python-version", text: "3.11" }), "3.11");
  assert.equal(hint({ name: ".python-version", text: "# yorum\n\n3.13.1\n3.12\n" }), "3.13");
  assert.equal(hint({ name: ".python-version", text: "3.9.18" }), null);
  assert.equal(hint({ name: ".python-version", text: "3.14" }), null);
  assert.equal(hint({ name: ".python-version", text: "pypy3.10" }), null);
  assert.equal(hint({ name: ".python-version", text: "3.12-dev" }), null);
  assert.equal(hint({ name: ".python-version", text: "3" }), null);
  assert.equal(hint({ name: ".python-version", text: "my-venv" }), null);
  assert.equal(hint({ name: ".python-version", text: "" }), null);
  assert.equal(hint({ name: "runtime.txt", text: "python-3.12.1\n" }), "3.12");
  assert.equal(hint({ name: "runtime.txt", text: "python-3.10.x" }), "3.10");
  assert.equal(hint({ name: "runtime.txt", text: "3.12" }), null);
  assert.equal(hint({ name: "runtime.txt", text: "python-2.7.18" }), null);
  assert.equal(hint({ name: "runtime.txt", text: "pypy-3.10" }), null);
  assert.equal(hint(null), null);
  assert.equal(hint({ name: "evil.txt", text: "3.12" }), null);
  assert.equal(hint({ name: ".python-version", text: 3.12 }), null);
  assert.equal(hint({ name: ".python-version", text: "3.12".padEnd(20_000, "0") }), null);
}

// --- Node sürümü ---
{
  const node = (engines) => detect({ entries: files("package.json"), manifest: { engines } }).versionHints.node;
  assert.equal(node({ node: "20" }), "20");
  assert.equal(node({ node: "22.11.0" }), "22");
  assert.equal(node({ node: "v20.1.0" }), "20");
  assert.equal(node({ node: "=22.1.0" }), "22");
  assert.equal(node({ node: ">=20" }), "20");
  assert.equal(node({ node: ">= 22" }), "22");
  assert.equal(node({ node: ">=20.0.0 <23" }), "20");
  assert.equal(node({ node: "^20.0.0" }), "20");
  assert.equal(node({ node: "^22" }), "22");
  assert.equal(node({ node: "~20.11" }), "20");
  assert.equal(node({ node: "20.x" }), "20");
  assert.equal(node({ node: "22.*" }), "22");
  assert.equal(node({ node: "20 - 22" }), "20");
  assert.equal(node({ node: "^20 || ^22" }), "20");
  assert.equal(node({ node: "^22 || ^20" }), "20");
  assert.equal(node({ node: "^18 || ^20" }), null);
  assert.equal(node({ node: ">=18" }), null);
  assert.equal(node({ node: ">=18 <=22" }), null);
  assert.equal(node({ node: "18.x" }), null);
  assert.equal(node({ node: "24" }), null);
  assert.equal(node({ node: "21" }), null);
  assert.equal(node({ node: ">20" }), null);
  assert.equal(node({ node: "<=22" }), null);
  assert.equal(node({ node: "<23" }), null);
  assert.equal(node({ node: "*" }), null);
  assert.equal(node({ node: "x" }), null);
  assert.equal(node({ node: "latest" }), null);
  assert.equal(node({ node: "lts/*" }), null);
  assert.equal(node({ node: "20.0.0-rc.1" }), null);
  assert.equal(node({ node: "" }), null);
  assert.equal(node({ node: 20 }), null);
  assert.equal(node({ node: ["20"] }), null);
  assert.equal(node({}), null);
  assert.equal(node(null), null);
  assert.equal(node("20"), null);
  assert.equal(node({ node: "9".repeat(5_000) }), null);
  // engines.node yalnız package.json varken okunur
  assert.equal(detect({ entries: [], manifest: { engines: { node: "20" } } }).versionHints.node, null);
}
assert.equal(minimumVersionFromRange(">=20", 1), 20);
assert.equal(minimumVersionFromRange(">=8.3", 2), "8.3");
assert.equal(minimumVersionFromRange("^8.3", 1), 8, "1 parça istenince yalnız ana sürüm döner");
assert.equal(minimumVersionFromRange("^8", 2), null, "2 parça isteyen ama minor yoksa null");

// --- Bozuk manifestler ---
for (const bad of [null, undefined, [], "x", 42, true]) {
  const d = detect({ entries: files("package.json"), manifest: bad });
  assert.equal(d.packageJson, true);
  assert.equal(d.staticSite, false);
  assert.equal(d.recommended, "nixpacks");
  assert.deepEqual(d.versionHints, emptyHints);
}
{
  const d = detect({ entries: files("package.json"), manifest: { scripts: "build", dependencies: ["vite"], devDependencies: 5, engines: "node" } });
  assert.equal(d.staticSite, false);
  assert.equal(d.recommended, "nixpacks");
  const nullProto = detect({ entries: files("package.json"), manifest: { scripts: { build: 5 }, dependencies: { vite: null } } });
  assert.equal(nullProto.staticSite, false);
  // prototip anahtarları dependency sayılmaz
  const proto = detect({ entries: files("package.json"), manifest: JSON.parse('{"scripts":{"build":"x"},"dependencies":{"__proto__":{"vite":"1"},"constructor":"x"}}') });
  assert.equal(proto.staticSite, false);
}

// --- Dockerfile EXPOSE ---
assert.equal(parseDockerfilePort("FROM node\nEXPOSE 8080\n"), 8080);
assert.equal(parseDockerfilePort("FROM node\nEXPOSE 8080/tcp\n"), 8080);
assert.equal(parseDockerfilePort("FROM node\nexpose 3000\n"), 3000);
assert.equal(parseDockerfilePort("FROM node\r\nEXPOSE 3000\r\n"), 3000);
assert.equal(parseDockerfilePort("EXPOSE 3000 4000\nEXPOSE 5000"), 3000);
assert.equal(parseDockerfilePort("FROM a\nEXPOSE 80\nFROM b\nEXPOSE 9000"), 80);
assert.equal(parseDockerfilePort("EXPOSE 5353/udp 8080"), 8080);
assert.equal(parseDockerfilePort("EXPOSE 5353/udp"), null);
assert.equal(parseDockerfilePort("  EXPOSE   7000  # yorum"), 7000);
assert.equal(parseDockerfilePort("# EXPOSE 9999\nEXPOSE 7001"), 7001);
assert.equal(parseDockerfilePort("FROM node\nCMD node app.js"), null);
assert.equal(parseDockerfilePort("EXPOSE $PORT"), null);
assert.equal(parseDockerfilePort("EXPOSE ${PORT:-3000}"), null);
assert.equal(parseDockerfilePort("EXPOSE 8000-8010"), null);
assert.equal(parseDockerfilePort("EXPOSE 0"), null);
assert.equal(parseDockerfilePort("EXPOSE 65536"), null);
assert.equal(parseDockerfilePort("EXPOSE 65535"), 65535);
assert.equal(parseDockerfilePort("EXPOSE 99999999999"), null);
assert.equal(parseDockerfilePort("EXPOSEX 80"), null);
assert.equal(parseDockerfilePort("RUN echo EXPOSE 80"), null);
assert.equal(parseDockerfilePort(""), null);
assert.equal(parseDockerfilePort(null), null);
assert.equal(parseDockerfilePort(42), null);
assert.equal(parseDockerfilePort("FROM x\n" + "# padding\n".repeat(10_000) + "EXPOSE 3000"), null, "64KB üstü Dockerfile okunmaz");
assert.equal(parseDockerfilePort("A".repeat(70_000) + "\nEXPOSE 3000"), null);
{
  const d = detect({ entries: files("Dockerfile"), dockerfileText: "FROM node:22\nEXPOSE 8080/tcp\n" });
  assert.equal(d.portHint, 8080);
  assert.equal(detect({ entries: files("Dockerfile"), dockerfileText: "FROM node:22\n" }).portHint, null);
  // Dockerfile listede yoksa içerik yok sayılır
  assert.equal(detect({ entries: files("README.md"), dockerfileText: "EXPOSE 3000" }).portHint, null);
  assert.equal(detect({ entries: files("Dockerfile"), dockerfileText: null }).portHint, null);
}

// --- Düşmanca adlar ---
{
  assert.equal(sanitizeEntryName("a\u0000b\u001f\u007fc\u0085d"), "abcd");
  assert.equal(sanitizeEntryName("x‮y z⁦"), "xyz");
  assert.equal(sanitizeEntryName("   "), null);
  assert.equal(sanitizeEntryName(""), null);
  assert.equal(sanitizeEntryName("\u0000\u0001"), null);
  assert.equal(sanitizeEntryName(5), null);
  assert.equal(sanitizeEntryName(null), null);
  assert.equal(sanitizeEntryName("a".repeat(10_000)).length, 100);

  const control = detect({ entries: files("Docker\u0000file", "docker-compose\n.yml", "package.json​") });
  assert.equal(control.dockerfile, false, "kontrol karakteri temizlenince Dockerfile'a dönüşen ad yanlış pozitif vermemeli");
  assert.equal(control.dockerCompose, false);
  assert.equal(control.packageJson, false);
  assert.ok(control.rootFiles.includes("Dockerfile"), "temizlenmiş ad yalnız rootFiles'ta görünür");

  const huge = detect({ entries: files("a".repeat(10_000), "Dockerfile") });
  assert.equal(huge.dockerfile, true);
  assert.ok(huge.rootFiles.every((name) => name.length <= 100));

  const many = Array.from({ length: 500 }, (_, index) => ({ name: `file-${index}.txt`, type: "file" }));
  many.push({ name: "Dockerfile", type: "file" });
  const manyResult = detect({ entries: many });
  assert.equal(manyResult.rootFiles.length, 100);
  assert.equal(manyResult.dockerfile, true, "bayraklar rootFiles sınırından bağımsız hesaplanır");
  assert.equal(manyResult.recommended, "dockerfile");

  const weird = detect({ entries: [null, undefined, 7, {}, { name: 5 }, { name: "" }, [], { name: "package.json", type: "file" }, "ok.txt", { name: "ok.txt", type: "file" }] });
  assert.equal(weird.packageJson, true);
  assert.deepEqual(weird.rootFiles, ["package.json", "ok.txt"], "çift adlar tekilleştirilir");
  assert.equal(detect({ entries: "Dockerfile" }).dockerfile, false);
  assert.equal(detect({ entries: { Dockerfile: 1 } }).dockerfile, false);

  // dönen nesne yalnız türetilmiş alanları içerir
  const serialized = JSON.stringify(detect({ entries: files("Dockerfile"), dockerfileText: "SECRET_TOKEN=abc\nEXPOSE 80", manifest: { name: "s3cr3t", scripts: { build: "TOKEN=zzz" } } }));
  assert.ok(!serialized.includes("SECRET_TOKEN") && !serialized.includes("s3cr3t") && !serialized.includes("zzz"));
}

// --- gatherDetectionInputs (sağlayıcıdan bağımsız okuma planı) ---
{
  const calls = [];
  const store = {
    "composer.json": JSON.stringify({ require: { php: "^8.3" } }),
    Dockerfile: "FROM php\nEXPOSE 9000\n",
    ".python-version": "3.12.1",
    "runtime.txt": "python-3.10.4",
  };
  const readText = async (name, maxEncoded) => { calls.push([name, maxEncoded]); return store[name] ?? null; };
  const entries = [...files("composer.json", "Dockerfile", "runtime.txt", ".python-version", "package.json", "README.md"), { name: "src", type: "dir" }];
  const out = await gatherDetectionInputs({ entries, readText });
  assert.deepEqual(out.composer, { require: { php: "^8.3" } });
  assert.equal(out.dockerfileText, store.Dockerfile);
  assert.deepEqual(out.pythonVersionFile, { name: ".python-version", text: "3.12.1" }, "birden çok varsa .python-version öncelikli");
  assert.deepEqual(calls.map(([name]) => name).sort(), [".python-version", "Dockerfile", "composer.json"], "en çok 3 dosya okunur; package.json okunmaz");
  assert.ok(calls.every(([, limit]) => Number.isInteger(limit) && limit > 0));
  assert.equal(calls.find(([name]) => name === "composer.json")[1], 180_000);

  const onlyRuntime = await gatherDetectionInputs({ entries: files("runtime.txt"), readText });
  assert.deepEqual(onlyRuntime.pythonVersionFile, { name: "runtime.txt", text: "python-3.10.4" });

  calls.length = 0;
  const none = await gatherDetectionInputs({ entries: files("README.md", "Dockerfile.dev"), readText });
  assert.deepEqual(none, { composer: null, dockerfileText: null, pythonVersionFile: null, requirementsText: null, envFiles: [] });
  assert.equal(calls.length, 0, "listede olmayan dosya istenmez");

  // dizin / symlink adlı dosyalar okunmaz
  const skipped = await gatherDetectionInputs({ entries: [{ name: "Dockerfile", type: "symlink" }, { name: "composer.json", type: "dir" }], readText });
  assert.deepEqual(skipped, { composer: null, dockerfileText: null, pythonVersionFile: null, requirementsText: null, envFiles: [] });
  assert.equal(calls.length, 0);

  // bozuk composer.json null olur, hata fırlatmaz
  const badJson = await gatherDetectionInputs({ entries: files("composer.json"), readText: async () => "{not json" });
  assert.equal(badJson.composer, null);
  const arrayJson = await gatherDetectionInputs({ entries: files("composer.json"), readText: async () => "[1]" });
  assert.equal(arrayJson.composer, null);

  // okuma hatası yukarı taşınır (çağıran detection:null yapar)
  await assert.rejects(gatherDetectionInputs({ entries: files("Dockerfile"), readText: async () => { throw new Error("boom"); } }), /boom/);
  // dosya dosya büyükse readText null döner; Dockerfile bayrağı yine de true
  const big = await gatherDetectionInputs({ entries: files("Dockerfile"), readText: async () => null });
  assert.equal(big.dockerfileText, null);
  assert.equal(detectDeployment({ entries: files("Dockerfile"), ...big }).dockerfile, true);
  // Dockerfile listede 64KB üstü boyutla geliyorsa hiç okunmaz
  calls.length = 0;
  const oversize = await gatherDetectionInputs({ entries: [{ name: "Dockerfile", type: "file", size: 70_000 }], readText });
  assert.equal(oversize.dockerfileText, null);
  assert.equal(calls.length, 0);
  // readText'ten gelen dev metin yine de 64KB'ta kesilir/yok sayılır
  const hugeText = await gatherDetectionInputs({ entries: files("Dockerfile"), readText: async () => "A".repeat(100_000) });
  assert.equal(hugeText.dockerfileText, null);
}

// --- Ağır derleme sinyalleri ---
{
  const codes = (input) => heavyBuildSignals(input).map((signal) => signal.code);
  assert.deepEqual(heavyBuildSignals(), []);
  assert.deepEqual(detect().buildSignals, []);
  // Sade Express projesi: sinyal yok.
  assert.deepEqual(codes({ entries: files("package.json"), manifest: { scripts: { start: "node server.js" }, dependencies: { express: "4" } } }), []);

  // BLA: bağımlılık (orta) ya da betikte açık çağrı (yüksek); ölçülmüş süre aralığı taşır.
  const blaDep = heavyBuildSignals({ manifest: { devDependencies: { "bla-agents": "3.8.3" } } })[0];
  assert.deepEqual(blaDep, { code: "bla_hardening", confidence: "medium", measured: { minSeconds: 39, maxSeconds: 100, basis: "bla_cold_73_chunks" } });
  assert.equal(heavyBuildSignals({ manifest: { scripts: { postbuild: "bla harden dist" } } })[0].confidence, "high");

  // Next.js + tip denetimi + tsc -b ölçümü.
  const next = heavyBuildSignals({ manifest: { scripts: { build: "tsc -b && next build" }, dependencies: { next: "15" } } });
  assert.deepEqual(next.map((signal) => signal.code), ["nextjs", "typecheck_in_build"]);
  assert.equal(next[0].confidence, "high");
  assert.equal(next[0].measured.basis, "next_build_sample");
  assert.equal(next[1].measured.basis, "tsc_build_sample");
  // tsc ama -b değil: tip denetimi var, ölçüm yok (uydurma süre yazılmaz).
  const vueTsc = heavyBuildSignals({ manifest: { scripts: { build: "vue-tsc --noEmit && vite build" } } })[0];
  assert.equal(vueTsc.code, "typecheck_in_build");
  assert.equal(vueTsc.measured, undefined);
  assert.deepEqual(codes({ manifest: { scripts: { build: "astro check && astro build" } } }), ["typecheck_in_build"]);
  // "tsconfig" gibi alt dize tip denetimi sayılmaz.
  assert.deepEqual(codes({ manifest: { scripts: { build: "vite build --config tsconfig-paths" } } }), []);

  // Monorepo: workspaces alanı veya kök araç dosyaları.
  assert.deepEqual(codes({ manifest: { workspaces: ["apps/*"] } }), ["monorepo"]);
  assert.deepEqual(codes({ manifest: { workspaces: { packages: ["a"] } } }), ["monorepo"]);
  for (const name of ["turbo.json", "nx.json", "pnpm-workspace.yaml", "lerna.json", "rush.json"]) assert.deepEqual(codes({ entries: files(name) }), ["monorepo"], name);
  // Dizin olarak gelen turbo.json sayılmaz.
  assert.deepEqual(codes({ entries: [{ name: "turbo.json", type: "dir" }] }), []);

  // İndirme yapan paketler.
  assert.deepEqual(codes({ manifest: { dependencies: { puppeteer: "22" } } }), ["puppeteer_download"]);
  assert.deepEqual(codes({ manifest: { dependencies: { "puppeteer-core": "22" } } }), [], "puppeteer-core tarayıcı indirmez");
  assert.deepEqual(codes({ manifest: { devDependencies: { cypress: "13" } } }), ["cypress_download"]);
  assert.deepEqual(codes({ manifest: { devDependencies: { "@playwright/test": "1" } } }), [], "playwright install betikte yoksa işaretlenmez");
  assert.deepEqual(codes({ manifest: { scripts: { postinstall: "playwright install --with-deps chromium" } } }), ["playwright_install"]);
  assert.deepEqual(codes({ manifest: { dependencies: { "@prisma/client": "5" } } }), ["prisma_generate"]);
  assert.deepEqual(codes({ manifest: { scripts: { build: "prisma generate && tsc" } } }), ["typecheck_in_build", "prisma_generate"]);

  // sharp: yalnız 0.33 öncesi.
  assert.deepEqual(codes({ manifest: { dependencies: { sharp: "^0.32.6" } } }), ["sharp_legacy"]);
  assert.deepEqual(codes({ manifest: { dependencies: { sharp: "0.29.0" } } }), ["sharp_legacy"]);
  assert.deepEqual(codes({ manifest: { dependencies: { sharp: "^0.33.5" } } }), []);
  assert.deepEqual(codes({ manifest: { dependencies: { sharp: "latest" } } }), [], "belirsiz aralıkta sessiz");

  // Yerel modüller: düşük güven, paket adları.
  const native = heavyBuildSignals({ manifest: { dependencies: { bcrypt: "5", "node-sass": "9" } } })[0];
  assert.deepEqual(native, { code: "native_modules", confidence: "low", packages: ["node-sass", "bcrypt"] });

  // Büyük kilit dosyası: listedeki boyuta göre; süre yazılmaz.
  assert.deepEqual(heavyBuildSignals({ entries: [{ name: "package-lock.json", type: "file", size: 2_500_000 }] }), [{ code: "large_lockfile", confidence: "medium" }]);
  assert.deepEqual(codes({ entries: [{ name: "package-lock.json", type: "file", size: 400_000 }] }), []);
  assert.deepEqual(codes({ entries: [{ name: "package-lock.json", type: "file" }] }), [], "boyut bilinmiyorsa sessiz");

  // Python ML paketleri: requirements.txt satır başı adlarından.
  assert.deepEqual(codes({ requirementsText: "flask==3\ntorch==2.3.0\n# tensorflow\ntensorflow-gpu>=2" }), ["pytorch", "tensorflow"]);
  assert.deepEqual(codes({ requirementsText: "torchvision==0.18\ntorchaudio\n" }), [], "yalnız torch adı");
  assert.deepEqual(codes({ requirementsText: "tensorflow-cpu==2.16" }), [], "zaten CPU sürümü");

  // detectDeployment üzerinden: manifest yalnız package.json varsa kullanılır; requirements.txt metni geçer.
  const viaDetect = detect({ entries: files("package.json", "requirements.txt"), manifest: { dependencies: { next: "15" } }, requirementsText: "torch\n" });
  assert.deepEqual(viaDetect.buildSignals.map((signal) => signal.code), ["nextjs", "pytorch"]);
  assert.deepEqual(detect({ entries: files("README.md"), manifest: { dependencies: { next: "15" } } }).buildSignals, [], "package.json yoksa manifest yok sayılır");
  // Kötü niyetli girdi: sinyaller asla dosya içeriği taşımaz.
  const hostile = heavyBuildSignals({ manifest: { scripts: { build: "next build # SECRET=abc" }, dependencies: { next: "x" } } });
  assert.ok(!JSON.stringify(hostile).includes("SECRET"));
}

console.log("✓ repository deployment detection (flags, static rules, versions, EXPOSE, hostile input, build signals)");
