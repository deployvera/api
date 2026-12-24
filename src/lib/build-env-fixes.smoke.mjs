// Ortamdan kaynaklanan derleme hataları: günlükten otomatik düzeltme ve kesin çözüm metni.
// Günlük parçaları gerçek (2026-10/12) başarısız derlemelerden alınıp anonimleştirildi.
import assert from "node:assert/strict";
import { buildFailureDiagnosis } from "./build-failure-diagnosis.js";
import { evaluateEnvFixes, nodeRangeFloors, requiredNodeFromLog } from "./build-env-fixes.js";
import { evaluateLearnedFixes } from "./build-preflight.js";
import { runBuildPreflight } from "./build-preflight-gate.js";
import { startAutoHeal } from "./build-auto-heal.js";
import { noteKey, revertedKey, settleTrial, trialKey } from "./build-envfix-trial.js";

const ebadengine = "Generating nixpacks configuration with: nixpacks plan -f json --env 'NIXPACKS_NODE_VERSION=22' #20 19.2 npm warn EBADENGINE Unsupported engine { package: '@vitejs/plugin-react@6.3.1', required: { node: '^20.19.0 || >=22.12.0' }, current: { node: 'v22.11.0', npm: '10.9.0' } } Cannot find module '@rolldown/binding-linux-x64-gnu' Node.js v22.11.0 ERROR: process \"/bin/bash -ol pipefail -c npm run build\" did not complete successfully: exit code: 1";
const requireEsm = "nixpacks plan -f json --env 'NIXPACKS_NODE_VERSION=22' Failed to compile. An error occurred in `next/font`. Error [ERR_REQUIRE_ESM]: require() of ES Module /app/node_modules/magic-string/dist/index.mjs not supported. ERROR: process \"npm run build\" did not complete successfully: exit code: 1";
const astro = "> astro build Node.js v22.11.0 is not supported by Astro! Please upgrade Node.js to a supported version: \">=22.12.0\" ERROR: process \"npm run build\" did not complete successfully: exit code: 1";
const pep668 = "#13 2.991 error: externally-managed-environment #13 2.991 × This environment is externally managed hint: See PEP 668 ERROR: process \"python -m pip install -r requirements.txt\" did not complete successfully: exit code: 1";
const devDeps = "⚠️ Build-time environment variable warning: NODE_ENV=<REDACTED> #16 1.135 sh: tsc: not found #16 ERROR: process \"/bin/sh -c npm run build:server\" did not complete successfully: exit code: 127";
const codeErrors = [
  "#12 26.73 Build failed with 1 error: CssSyntaxError: Missing closing } at @media at aggregateBindingErrorsIntoJsError (file:///app/node_modules/rolldown/dist/shared/error-X.mjs:50:18) ERROR: process \"npm run build\" did not complete successfully: exit code: 1",
  "Type error: Property 'x' does not exist on type 'Y'. error TS2339 ERROR: process \"npm run build\" did not complete successfully: exit code: 1",
  "Error occurred prerendering page \"/hesap\". Export encountered an error, exiting the build. exit code: 1",
];
const lockOutOfSync = "npm error `npm ci` can only install packages when your package.json and package-lock.json or npm-shrinkwrap.json are in sync. Please update your lock file";

const pick = (logText, settings = {}, envKeys = []) => evaluateLearnedFixes({ logText, settings, envKeys })[0];

// Sürüm aralığı ve gereken sürüm.
assert.deepEqual(nodeRangeFloors("^20.19.0 || >=22.12.0"), [[20, 19], [22, 12]]);
assert.deepEqual(nodeRangeFloors("<20 || latest"), []);
assert.deepEqual(requiredNodeFromLog(ebadengine), { version: "22.12", current: "22.11" });
assert.equal(requiredNodeFromLog(astro)?.version, "22.12");
assert.equal(requiredNodeFromLog(requireEsm)?.version, "22.12");
assert.equal(requiredNodeFromLog("EBADENGINE required: { node: '>=18' } current: { node: 'v22.11.0' }"), null, "zaten karşılanan aralık düzeltme üretmez");

// Node sürümü: Nixpacks -> Railpack + sürüm; Railpack -> yalnız değişken; kullanıcı kendi değerini koyduysa dokunulmaz; Dockerfile -> kesin çözüm metni.
const nix = pick(ebadengine, { buildPack: "nixpacks" });
assert.equal(nix.severity, "fix");
assert.deepEqual(nix.fix, { field: "buildPack", from: "nixpacks", to: "railpack", env: { key: "RAILPACK_NODE_VERSION", value: "22.12" } });
assert.match(nix.message.tr, /Node 22\.12 seçildi|Node 22\.12/);
assert.match(nix.message.en, /retried once/);
assert.equal(pick("EBADENGINE required: { node: '>=22.12.0' } exit code: 1", { buildPack: "railpack" }), undefined, "günlükte mevcut sürüm yoksa tahmin yapılmaz");
const rail = pick("current: { node: 'v22.11.0' } required: { node: '>=22.12.0' } EBADENGINE", { buildPack: "railpack" });
assert.deepEqual(rail.fix, { field: "env", key: "RAILPACK_NODE_VERSION", to: "22.12" });
assert.match(pick("current: { node: 'v22.11.0' } required: { node: '>=22.12.0' } EBADENGINE", { buildPack: "railpack" }, ["RAILPACK_NODE_VERSION"]).message.tr, /RAILPACK_NODE_VERSION değerini 22\.12/);
const docker = pick(astro, { buildPack: "dockerfile" });
assert.equal(docker.severity, "warn");
assert.match(docker.message.en, /FROM node:22\.12-slim/);
assert.match(docker.message.tr, /FROM node:22\.12-slim/);
assert.equal(pick(requireEsm, { buildPack: "nixpacks" }).fix.env.value, "22.12");

// PEP 668.
assert.deepEqual(pick(pep668, { buildPack: "nixpacks" }).fix, { field: "env", key: "PIP_BREAK_SYSTEM_PACKAGES", to: "1" });
assert.equal(pick(pep668, { buildPack: "nixpacks" }, ["PIP_BREAK_SYSTEM_PACKAGES"]), undefined);
assert.equal(pick(pep668, { buildPack: "dockerfile" }).severity, "warn");

// NODE_ENV derleme zamanında: yalnız env tanımlı ve 127 + "not found" varsa.
assert.deepEqual(pick(devDeps, { buildPack: "dockerfile" }, ["NODE_ENV"]).fix, { field: "envRuntimeOnly", key: "NODE_ENV" });
assert.equal(pick(devDeps, { buildPack: "dockerfile" }, []), undefined);
assert.equal(pick(devDeps.replace("exit code: 127", "exit code: 1"), { buildPack: "dockerfile" }, ["NODE_ENV"]), undefined);

// Gerçek kod hataları hiçbir düzeltme üretmez (yeniden deneme yok).
for (const log of codeErrors) {
  for (const buildPack of ["nixpacks", "railpack", "dockerfile"]) assert.equal(pick(log, { buildPack }, ["NODE_ENV"]), undefined, log.slice(0, 40));
}
assert.equal(evaluateEnvFixes({ logText: "" }), null);

// Tanı: kök neden Node sürümü iken yerel bağlantı hatası "native_dependency" sayılmaz; kod hataları Node sürümü sayılmaz.
assert.equal(buildFailureDiagnosis(ebadengine).code, "node_version");
assert.equal(buildFailureDiagnosis(astro).code, "node_version");
assert.equal(buildFailureDiagnosis(requireEsm).code, "node_version");
assert.equal(buildFailureDiagnosis(codeErrors[0]).code, "compile");
assert.equal(buildFailureDiagnosis(pep668).code, "dependencies");
assert.equal(buildFailureDiagnosis(devDeps).code, "missing_module");
assert.equal(buildFailureDiagnosis("Cannot find native binding. npm has a bug").code, "native_dependency");

// Dockerfile'da kilit dosyası: dokunmadan tam çözüm.
const lock = pick(lockOutOfSync, { buildPack: "dockerfile" });
assert.equal(lock.severity, "warn");
assert.match(lock.message.tr, /npm install/);

// Kapı: Nixpacks projesi Railpack'e alınır ve sürüm değişkeni yazılır; NODE_ENV yalnız çalışma zamanına çekilir.
const gate = async (logText, application, envs) => {
  const calls = [];
  const summary = await runBuildPreflight({
    uuid: "app-1", application, deployment: { id: "dep-env", user_id: "u1", repo_url: "https://github.com/a/b" },
    source: "MANUAL", currentSha: "abc123", env: { BUILD_PREFLIGHT_MODE: "enforce" },
    deps: {
      collect: async () => null, listEnvs: async () => envs,
      latestBuild: async () => ({ status: "failed", created_at: new Date().toISOString(), deployment_uuid: "b1", commit: "abc123" }),
      buildLogs: async () => JSON.stringify([{ output: logText }]), diagnose: async (logs) => buildFailureDiagnosis(logs).code,
      applicationSettings: (app) => ({ buildPack: app.build_pack, port: 3000, isStatic: false, baseDirectory: "/", dockerfileLocation: "/Dockerfile" }),
      patchApplication: async (_uuid, body) => { calls.push(["patch", body]); },
      setBuildEnv: async (_uuid, key, value) => { calls.push(["buildEnv", key, value]); },
      setRuntimeEnv: async (_uuid, key, value) => { calls.push(["runtimeEnv", key, value]); },
      recordPort: async () => {}, readPrevious: async () => null, store: async () => {}, logger: { log() {}, warn() {} },
    },
  });
  return { calls, summary };
};
{
  const { calls, summary } = await gate(ebadengine, { build_pack: "nixpacks", install_command: null, git_branch: "main" }, []);
  assert.deepEqual(calls, [["patch", { build_pack: "railpack" }], ["buildEnv", "RAILPACK_NODE_VERSION", "22.12"]]);
  assert.ok(summary.findings.some((item) => item.code === "node_version_bumped" && item.applied === true));
}
{
  const { calls } = await gate(devDeps, { build_pack: "dockerfile", install_command: null, git_branch: "main" }, [{ key: "NODE_ENV", value: "production", is_buildtime: true }]);
  assert.deepEqual(calls, [["runtimeEnv", "NODE_ENV", "production"]]);
}
{
  const { calls } = await gate(codeErrors[1], { build_pack: "nixpacks", install_command: null, git_branch: "main" }, []);
  assert.deepEqual(calls, []);
}

// Kendi kendine onarım: ortam hatasında bir kez yeniden derler; açıklama (warn) ve kod hatası tetiklemez.
{
  const claimed = new Set();
  let redeploys = 0;
  const deps = (log, buildPack = "nixpacks") => ({
    latestFinishedBuild: async () => ({ status: "failed", deployment_uuid: "b1" }),
    getApplication: async () => ({ build_pack: buildPack, install_command: null }),
    buildLogs: async () => JSON.stringify([{ output: log }]),
    settings: (app) => ({ buildPack: app.build_pack }),
    envKeys: async () => [],
    claim: async (key) => (claimed.has(key) ? false : (claimed.add(key), true)),
    redeploy: async () => { redeploys += 1; },
    logger: { log() {}, warn() {} },
  });
  assert.equal(await startAutoHeal("app-n", { deps: deps(ebadengine) }), true);
  assert.equal(await startAutoHeal("app-n", { deps: deps(ebadengine) }), false, "aynı neden 7 günde bir kez");
  assert.equal(await startAutoHeal("app-c", { deps: deps(codeErrors[0]) }), false);
  assert.equal(await startAutoHeal("app-d", { deps: deps(astro, "dockerfile") }), false, "yalnız açıklama: yeniden derleme yok");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(redeploys, 1);
}

// Railpack denemesi: geçiş -> yeniden derleme başarısız -> geri al; başarılı -> kalıcı.
{
  const store = new Map();
  const redis = { get: async (k) => store.get(k) ?? null, set: async (k, v) => { store.set(k, v); }, del: async (k) => { store.delete(k); }, getDel: async (k) => { const v = store.get(k) ?? null; store.delete(k); return v; } };
  const calls = [];
  const builds = [];
  const io = {
    redis, builds: async () => builds, logger: { log() {}, warn() {} },
    patchApplication: async (_u, body) => { calls.push(["patch", body]); },
    deleteEnvByKey: async (_u, key) => { calls.push(["delete", key]); },
    setBuildEnv: async (_u, key, value) => { calls.push(["set", key, value]); },
  };
  const gateIo = (envs) => ({
    collect: async () => null, listEnvs: async () => envs,
    latestBuild: async () => ({ status: "failed", created_at: "2026-12-20T10:00:00Z", deployment_uuid: "b1", commit: "abc123" }),
    buildLogs: async () => JSON.stringify([{ output: ebadengine }]), diagnose: async (logs) => buildFailureDiagnosis(logs).code,
    applicationSettings: (app) => ({ buildPack: app.build_pack, port: 3000, isStatic: false, baseDirectory: "/", dockerfileLocation: "/Dockerfile" }),
    patchApplication: async () => {}, setBuildEnv: async () => {}, recordPort: async () => {}, readPrevious: async () => null, store: async () => {}, logger: { log() {}, warn() {} },
    recordTrial: async (uuid, record) => { store.set(trialKey(uuid), JSON.stringify(record)); },
    trialReverted: async (uuid) => store.has(revertedKey(uuid)),
    takeRevertNote: async (uuid) => Boolean(await redis.getDel(noteKey(uuid))),
  });
  const deploy = (envs = []) => runBuildPreflight({ uuid: "app-t", application: { build_pack: "nixpacks", install_command: null, git_branch: "main" }, deployment: { id: "dep-t", user_id: "u1", repo_url: "https://github.com/a/b" }, source: "MANUAL", currentSha: "abc123", env: { BUILD_PREFLIGHT_MODE: "enforce" }, deps: gateIo(envs) });

  // 1) geçiş uygulanır ve kaydedilir; 2) yeniden derleme başarısız -> yalnız bizim değişiklik geri alınır.
  assert.ok((await deploy()).findings.some((item) => item.code === "node_version_bumped" && item.applied));
  assert.equal(JSON.parse(store.get(trialKey("app-t"))).existed, false);
  builds.push({ status: "failed", created_at: new Date(Date.now() + 60_000).toISOString() });
  assert.equal(await settleTrial("app-t", io), true);
  assert.deepEqual(calls, [["patch", { build_pack: "nixpacks" }], ["delete", "RAILPACK_NODE_VERSION"]]);
  assert.ok(!store.has(trialKey("app-t")));
  // Geri alma sonrası: aynı geçiş tekrarlanmaz, kullanıcıya not gösterilir (bir kez).
  const after = await deploy();
  assert.ok(after.findings.some((item) => item.code === "railpack_trial_reverted"));
  assert.ok(!after.findings.some((item) => item.code === "node_version_bumped" && item.applied));
  assert.ok(!(await deploy()).findings.some((item) => item.code === "railpack_trial_reverted"), "not yalnız bir kez");

  // Kullanıcının önceden var olan değişkeni: silinmez, eski değerine döner.
  store.clear(); calls.length = 0; builds.length = 0;
  await deploy([{ key: "RAILPACK_NODE_VERSION", value: "20" }]);
  builds.push({ status: "error", created_at: new Date(Date.now() + 60_000).toISOString() });
  assert.equal(await settleTrial("app-t", io), true);
  assert.deepEqual(calls, [["patch", { build_pack: "nixpacks" }], ["set", "RAILPACK_NODE_VERSION", "20"]]);

  // Başarılı yeniden derleme: değişiklik kalır, kayıt silinir; sonraki bağımsız hata geri almaz.
  store.clear(); calls.length = 0; builds.length = 0;
  await deploy();
  builds.push({ status: "finished", created_at: new Date(Date.now() + 60_000).toISOString() });
  assert.equal(await settleTrial("app-t", io), false);
  assert.ok(!store.has(trialKey("app-t")));
  builds.push({ status: "failed", created_at: new Date(Date.now() + 120_000).toISOString() });
  assert.equal(await settleTrial("app-t", io), false);
  assert.deepEqual(calls, []);
  // Henüz sonuç yok: kayıt durur.
  await deploy(); builds.length = 0;
  assert.equal(await settleTrial("app-t", io), false);
  assert.ok(store.has(trialKey("app-t")));
}
console.log("✓ build env fixes");
