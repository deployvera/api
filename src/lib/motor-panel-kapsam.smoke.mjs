import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

// Motor satırında panel özellikleri motora gider; Coolify'a giden HER istek testi düşürür (koruma testi).
process.env.COOLIFY_URL = "http://coolify.test";
process.env.COOLIFY_TOKEN = "t";
process.env.COOLIFY_SERVER_UUID = "s";
process.env.ENGINE_RUNTIME_ENABLED = "true";
process.env.ENGINE_RUNTIME_URL = "http://engine.test";
process.env.ENGINE_RUNTIME_TOKEN = "engine-token";
process.env.SOURCE_LOCATION_ENABLED = "true";
process.env.DEPLOYMENT_STORAGE_ENABLED = "true";

const W = "/v1/workloads/dv-aaaaaaaaaaaa";
const calls = [];
let state;
const reset = (over = {}) => {
  calls.length = 0;
  state = {
    workload: {
      id: "dv-aaaaaaaaaaaa", port: 3000, replicas: 1, current_release: 5, hosts: ["x.apps.example.com"],
      source: { kind: "git", url: "https://github.com/a/b", ref: "main", base_directory: "apps/web" },
      spec: { strategy: "railpack", limits: { memory_mb: 256 }, edge: { noindex: true, noindex_hosts: ["x.apps.example.com"] } }, ...over.workload,
    },
    env: over.env ?? [{ key: "A", scope: "runtime" }, { key: "B", scope: "both" }],
    releases: over.releases ?? [],
  };
};
globalThis.fetch = async (url, init = {}) => {
  const { host, pathname } = new URL(url);
  const method = init.method ?? "GET";
  assert.equal(host, "engine.test", `motor satırı Coolify'a gitti: ${method} ${pathname}`);
  const body = init.body ? JSON.parse(init.body) : undefined;
  calls.push({ method, path: pathname, body });
  let out = {};
  if (pathname === W && method === "PATCH") state.workload = { ...state.workload, ...body };
  if (pathname === W) out = state.workload;
  if (pathname === `${W}/env`) {
    if (method === "PATCH") {
      const named = new Set([...Object.keys(body.set), ...body.unset]);
      state.env = [...state.env.filter((v) => !named.has(v.key)), ...Object.entries(body.set).map(([key, v]) => ({ key, scope: v.scope }))];
    }
    if (method === "PUT") state.env = Object.entries(body.vars ?? body).map(([key, v]) => ({ key, scope: v.scope }));
    out = { keys: state.env.map((v) => v.key), vars: state.env };
  }
  if (pathname === `${W}/releases`) out = state.releases;
  if (pathname === `${W}/deploy` || pathname === `${W}/rollback`) out = { id: 9, status: "queued" };
  if (pathname === `${W}/logs`) return { ok: true, status: 200, headers: new Map(), text: async () => "satır" };
  return { ok: true, status: 200, headers: new Map(), text: async () => JSON.stringify(out) };
};
const writes = () => calls.filter((c) => c.method !== "GET").map((c) => `${c.method} ${c.path.slice(W.length) || "/"}`);
const lastBody = (method) => calls.findLast((c) => c.method === method).body;

const runtime = await import("./runtime.js");
const engineLib = await import("./engine-runtime.js");
const sourceLocation = await import("./source-location.js");
const { environmentScope, validateDatabaseProtocol } = await import("./environment-scope.js");
const coolifyReal = await import("./coolify.js");
runtime.__setGitSource(async () => ({ url: "https://github.com/a/b", token: null }));
const gateLog = [];
const openGates = {
  admit: async (user, create) => { gateLog.push(`admit:${user}`); gateLog.push((await create()).deployments[0].deployment_uuid); },
  risk: async (uuid, app) => { gateLog.push(`risk:${app.git_branch}`); return { sha: "s" }; },
  preflight: async (uuid, app, source) => { gateLog.push(`preflight:${source}`); },
  record: async (uuid, result, source) => { gateLog.push(`record:${source}`); },
};
runtime.__setDeployGates(openGates);

const row = {
  id: "d1", user_id: "u", service_id: "s1", name: "web", runtime: "ENGINE", engine_workload_id: "dv-aaaaaaaaaaaa", coolify_app_uuid: "app-1",
  coolify_resource_kind: "APPLICATION", build_pack: "railpack", source_provider: "PUBLIC", repo_url: "https://github.com/a/b", branch: "main",
  domain: "https://x.apps.example.com", custom_domain: null, exposure: "PUBLIC", status: "LIVE", port: 3000,
};
class DeployError extends Error { constructor(code, message) { super(message); this.code = code; } }

// deployments.js'in gerçek işlevleri, yalnız istenenler: üst düzey tanım "\n}" ile biter.
const source = readFileSync(new URL("./deployments.js", import.meta.url), "utf8");
const cut = (name) => {
  const found = source.match(new RegExp(`\\n(?:export )?((?:async )?function ${name}\\([\\s\\S]*?\\n\\})\\n`));
  assert.ok(found, name);
  return found[1];
};
const constant = (name) => source.match(new RegExp(`\\nconst ${name} =[\\s\\S]*?;\\n`))[0];
const db = [];
const events = [];
// Yalnız saf biçimlendirici açık; başka her coolify erişimi testi düşürür.
const coolify = new Proxy({}, { get(_t, key) {
  if (key === "applicationBuildSettings") return coolifyReal.applicationBuildSettings;
  throw new Error(`motor satırı coolify.${String(key)} çağırdı`);
} });
const load = (names, extra = {}, constants = []) => runInNewContext(
  `${constants.map(constant).join("")}${names.map(cut).join("\n")}\n({${names.join(",")}})`,
  {
    DeployError, coolify, runtime, isEngine: runtime.isEngine, ...engineLib, environmentScope, validateDatabaseProtocol, ...sourceLocation, process, console, URL,
    findDeployment: async () => ({ ...row }), assertServiceOperable() {}, isBuildLimitKey: (key) => /^DEPLOYVERA_BUILD_/i.test(key),
    ENV_KEY: /^[A-Z_][A-Z0-9_]*$/i, ROLLBACK_PREVIOUS: "previous",
    acquireServiceMutationLocks: async () => ({ serviceIds: ["s1"], token: "l" }), releaseServiceMutationLocks: async () => events.push("unlock"),
    acquireBuildSlot: async () => events.push("slot"), releaseBuildSlot: async () => events.push("unslot"),
    withUser: async (_u, fn) => fn(async (text, ...values) => { db.push({ sql: text.join("?"), values }); return []; }),
    setStatus: async (_u, _i, status) => ({ status }), recordEvent: async () => {},
    ...extra,
  },
);
// vm içinden dönen nesnelerin prototipi farklıdır; karşılaştırma için düzleştir.
const plain = (value) => JSON.parse(JSON.stringify(value));

// Ortam değişkenleri: liste değersiz, tekil ve toplu yazma yalnız adı geçenleri değiştirir (tek PATCH).
{
  const env = load(["listEnv", "setEnvVar", "removeEnvVar", "setEnvBulk"], {}, ["ENGINE_ENV_REFUSALS"]);
  reset();
  const listed = await env.listEnv("u", "d1");
  assert.deepEqual(plain(listed.map((e) => [e.uuid, e.value, e.value_hidden, e.is_buildtime])), [["A", null, true, false], ["B", null, true, true]]);
  await assert.rejects(env.removeEnvVar("u", "d1", "YOK"), { code: "ENV_NOT_FOUND" });
  await assert.rejects(env.setEnvVar("u", "d1", "PORT", "80"), { code: "ENV_KEY_RESERVED" });
  await assert.rejects(env.setEnvVar("u", "d1", "A", "ş".repeat(9000)), { code: "ENV_VALUE_TOO_LONG" });
  assert.deepEqual(writes(), [], "reddedilen istek motora yazmaz");

  const bulk = await env.setEnvBulk("u", "d1", [{ key: "A", value: "1" }, { key: "B", value: "2", buildTime: true }, { key: "GIT_TOKEN", value: "3", buildTime: true }, { key: "PORT", value: "1" }]);
  assert.equal(bulk.saved, 3);
  assert.deepEqual(plain(bulk.skipped), [{ key: "PORT", reason: "RESERVED_KEY" }]);
  assert.deepEqual(writes(), ["PATCH /env"]);
  assert.deepEqual(plain(state.env), [{ key: "A", scope: "runtime" }, { key: "B", scope: "both" }, { key: "GIT_TOKEN", scope: "runtime" }]);

  for (const key of ["USER", "LD_PRELOAD", "GIT_TOKEN"]) assert.equal(engineLib.engineEnvValue(key, "x", true).scope, "runtime", key);
  reset();
  await env.setEnvVar("u", "d1", "C", "yeni");
  assert.deepEqual(plain(lastBody("PATCH")), { set: { C: { value: "yeni", scope: "runtime" } }, unset: [] });
  await env.removeEnvVar("u", "d1", "A");
  assert.deepEqual(plain(lastBody("PATCH")), { set: {}, unset: ["A"] });
  assert.deepEqual(plain(state.env.map((v) => v.key)), ["B", "C"], "öbür değişkenler kalır");
}

// Derleme ayarları: port, kök dizin, Dockerfile yolu, yöntem, statik ve sürüm; taşınamayan alan reddedilir.
{
  const names = ["settingsFromProvider", "dependencyPatchOff", "assertBuildSettingsTarget", "normalizeBuildSettings", "engineBuildSettings", "updateEngineBuildSettings",
    "getDeploymentBuildSettings", "updateDeploymentBuildSettings", "setDependencyPatch", "withoutUnchangedSourceLocation", "sourceLocationFor", "normalizePublishDirectory", "normalizeNodeVersion", "normalizePhpVersion", "normalizePythonVersion", "normalizeBuildCommand"];
  const build = load(names, { BUILD_PACKS: new Set(["nixpacks", "railpack", "static", "dockerfile"]) }, ["STATIC_BUILD_PACKS", "AUTO_BUILD_PACKS", "VERSION_ENV_KEYS", "versionEnvKey"]);
  const base = { isStatic: false, port: 3000, nodeVersion: "auto", phpVersion: "auto", pythonVersion: "auto", installCommand: "", buildCommand: "", startCommand: "" };
  reset({ env: [] });
  const read = await build.getDeploymentBuildSettings("u", "d1");
  assert.deepEqual([read.buildPack, read.port, read.baseDirectory, read.nodeVersion, read.dependencyPatch], ["railpack", 3000, "/apps/web", "auto", false]);

  await build.updateDeploymentBuildSettings("u", "d1", { ...base, port: 4000, buildPack: "dockerfile", baseDirectory: "/api", dockerfileLocation: "/docker/Dockerfile.prod" });
  assert.deepEqual(writes(), ["PATCH /"]);
  assert.deepEqual(lastBody("PATCH"), {
    port: 4000, source: { kind: "git", url: "https://github.com/a/b", ref: "main", base_directory: "api", dockerfile: "docker/Dockerfile.prod" },
    spec: { strategy: "dockerfile", limits: { memory_mb: 256 }, edge: { noindex: true, noindex_hosts: ["x.apps.example.com"] } },
  });
  assert.deepEqual(plain(db.at(-1).values), [4000, "dockerfile", "d1"]);

  reset({ env: [] });
  await build.updateDeploymentBuildSettings("u", "d1", { ...base, isStatic: true, publishDirectory: "/dist", nodeVersion: "22", baseDirectory: "/" });
  assert.deepEqual(writes(), ["PATCH /env", "PATCH /"]);
  assert.deepEqual(state.env, [{ key: "RAILPACK_NODE_VERSION", scope: "build" }]);
  assert.equal(state.workload.spec.publish_directory, "/dist");
  assert.equal("base_directory" in state.workload.source, false);
  await build.updateDeploymentBuildSettings("u", "d1", { ...base, nodeVersion: "keep" });
  assert.equal("publish_directory" in state.workload.spec, false, "statik kapatılınca dizin kalkar");

  reset();
  for (const bad of [{ startCommand: "npm start" }, { installCommand: "npm ci" }, { buildPack: "nixpacks", phpVersion: "8.3" }]) {
    await assert.rejects(build.updateDeploymentBuildSettings("u", "d1", { ...base, ...bad }), { code: "BUILD_SETTINGS_UNSUPPORTED" });
  }
  await assert.rejects(build.setDependencyPatch("u", "d1", true), { code: "BUILD_SETTINGS_UNSUPPORTED" });
  state.releases = [{ id: 6, status: "building" }];
  await assert.rejects(build.updateDeploymentBuildSettings("u", "d1", base), { code: "BUILD_IN_PROGRESS" });
  assert.deepEqual(writes(), [], "yarım ayar uygulanmaz");
}

// Depo/dal: kök dizin korunur; Gitea göçü ve hizmet taşıma açıkça reddedilir.
{
  reset();
  const { updateDeployment } = load(["updateDeployment"], {
    authenticatedResourceActor: () => "u", assertActingUserRepositoryAccess: async () => {}, normalizeDeploymentName: (v) => v, normalizeRepoUrl: (v) => v, normalizeBranch: (v) => v,
    repositoryCloneUrl: (v) => v, installationId: String, internalGiteaCloneUrl: () => null,
  });
  await updateDeployment("u", "d1", { name: "web", repoUrl: "https://github.com/a/yeni", branch: "dev" });
  assert.deepEqual(lastBody("PATCH"), { source: { kind: "git", url: "https://github.com/a/yeni", ref: "dev", base_directory: "apps/web" } });

  reset();
  const refused = load(["moveDeployment"], {
    UUID: /^[a-f0-9-]{36}$/, authenticatedResourceActor: () => "u",
  });
  await assert.rejects(refused.moveDeployment("u", "d1", "11111111-1111-4111-8111-111111111111"), { code: "DEPLOYMENT_MOVE_UNSUPPORTED" });
  assert.deepEqual(writes(), []);
  for (const name of ["startAdminGiteaSourceMigration", "completeAdminSourceMigration"]) {
    const text = cut(name);
    assert.ok(text.indexOf("isEngine(deployment)) throw") > 0 && !/coolify\./.test(text.slice(0, text.indexOf("isEngine(deployment)) throw"))), name);
  }
}

// Push: yalnız izlenen dal motorda commit'iyle derlenir; kapılar derlemeden önce, tetikleyici kaydı sonra.
{
  reset();
  const { queuePushBuild } = load(["engineDeploymentOf", "queuePushBuild"], {
    holdPushIfStopped: async () => false,
    runtime: { ...runtime, engineRowByCoolifyUuid: (uuid) => runtime.engineRowByCoolifyUuid(uuid, { lookup: async () => ({ user_id: "u", deployment_id: "d1", runtime: "ENGINE", engine_workload_id: "dv-aaaaaaaaaaaa" }) }) },
  });
  assert.equal((await queuePushBuild("app-1", { branch: "baska", commit: "c1" })).reason, "BRANCH_MISMATCH");
  assert.deepEqual(writes(), []);
  gateLog.length = 0;
  await queuePushBuild("app-1", { branch: "main", commit: "c1" });
  assert.deepEqual(writes(), ["POST /deploy"]);
  assert.deepEqual(lastBody("POST"), { ref: "c1" });
  assert.deepEqual(gateLog, ["risk:main", "preflight:PUSH", "record:PUSH"]);
  assert.equal(await runtime.engineRowByCoolifyUuid("app-2", { lookup: async () => ({ runtime: "COOLIFY" }) }), null);
}

// Elle ve commit'le derleme: hesap sınırı, risk taraması ve ön kontrol motorda da geçerli.
{
  reset(); gateLog.length = 0;
  const { deployRepositoryCommit } = load(["deployRepositoryCommit"], {
    resolveRepositoryCommit: async () => ({ sha: "a".repeat(40), shortSha: "aaaaaaa", message: "m" }),
    assertCommitOnConfiguredBranch: async () => {}, assertDeploymentSourceAccess: async () => {},
  });
  await deployRepositoryCommit("u", "d1", "a".repeat(40));
  assert.deepEqual(lastBody("POST"), { ref: "a".repeat(40) });
  assert.deepEqual(gateLog, ["admit:u", "risk:main", "preflight:MANUAL", "record:MANUAL", "dv-aaaaaaaaaaaa/engine-9"]);

  reset();
  runtime.__setDeployGates({ ...openGates, risk: async () => { throw Object.assign(new Error("risk"), { code: "DEPLOYMENT_POLICY_BLOCKED" }); } });
  await assert.rejects(runtime.deploy(row, {}), { code: "DEPLOYMENT_POLICY_BLOCKED" });
  runtime.__setDeployGates({ ...openGates, admit: async () => { throw Object.assign(new Error("x"), { code: "BUILD_IN_PROGRESS" }); } });
  await assert.rejects(runtime.deploy(row, { actorUserId: "u" }), (e) => e.name === "CoolifyError" && e.status === 409 && e.code === "BUILD_IN_PROGRESS");
  assert.deepEqual(writes(), [], "engellenen derleme motora gitmez");
  runtime.__setDeployGates(openGates);
}

// Ön kontrol düzeltmeleri: port motora yazılır, taşınamayan düzeltme hata verir (bulgu uyarı kalır), değer sızmaz.
{
  reset();
  let deps;
  runtime.__setDeployGates({ ...openGates, preflight: async (_u, _a, _s, _sha, { loadDeps }) => { deps = await loadDeps(); } });
  await runtime.deploy(row, {});
  runtime.__setDeployGates(openGates);
  assert.deepEqual((await deps.listEnvs()).map((e) => [e.key, Boolean(e.value)]), [["A", true], ["B", true]]);
  await deps.patchApplication("app-1", { ports_exposes: "8080" });
  assert.equal(state.workload.port, 8080);
  await assert.rejects(deps.patchApplication("app-1", { install_command: "x" }), { code: "ENGINE_SETTING_UNSUPPORTED" });
  await assert.rejects(deps.setRuntimeEnv("app-1", "X", "1"), { code: "ENGINE_SETTING_UNSUPPORTED" });
}

// Geri dönüş: yeniden başlatmanın açtığı aynı imajlı sürüm "önceki" sayılmaz; budanmış imaj listelenmez.
{
  const release = (id, image, source_ref, extra) => ({ id, status: id === 5 ? "live" : "superseded", image, source_ref, created_at: `2026-12-2${id}T00:00:00Z`, ...extra });
  reset({ releases: [release(5, "img:b", "restart"), release(4, "img:b", "bbbbbbb1"), release(3, "img:c", "ccccccc1", { image_purged_at: "2026-12-20" }), release(2, "img:a", "aaaaaaa1"), { id: 1, status: "failed", image: "" }] });
  const roll = load(["listRollbackOptions", "rollbackEngineBuild"]);
  assert.deepEqual(plain(await roll.listRollbackOptions("u", "d1")).map((o) => [o.buildId, o.commit, o.isCurrent]), [["engine-5", "bbbbbbb1", true], ["engine-2", "aaaaaaa1", false]]);
  await roll.rollbackEngineBuild("u", row, "previous");
  assert.deepEqual(lastBody("POST"), { release: 2 });
  await assert.rejects(roll.rollbackEngineBuild("u", row, "engine-3"), { code: "ROLLBACK_IMAGE_UNAVAILABLE" });
  await assert.rejects(roll.rollbackEngineBuild("u", row, "engine-1"), { code: "ROLLBACK_BUILD_INVALID" });
  assert.deepEqual(writes(), ["POST /rollback"]);
}

// Erişim modu, alan adı, önizleme parolası.
{
  let exposure = "PUBLIC";
  const custom = { custom_domain: "shop.example.org" };
  const { setDeploymentExposure } = load(["setDeploymentExposure"], {
    findDeployment: async () => ({ ...row, ...custom, exposure }), findSourceMigration: async () => null, sourceMigrationOpenStates: [], rowIncludeWww: () => false,
    customDomainUrls: (domain, fallback) => [`https://${domain}`, fallback],
  });
  reset();
  await setDeploymentExposure("u", "d1", "PRIVATE");
  assert.deepEqual(state.workload.hosts, []);
  assert.deepEqual(state.workload.spec.edge, { noindex: false, noindex_hosts: [] });
  assert.equal(db.at(-1).values[0], "PRIVATE");
  const written = db.length;
  await assert.rejects(setDeploymentExposure("u", "d1", "PRIVATE"), { code: "EXPOSURE_UNSUPPORTED" }); // trafik motorda değil: "özel" denemez
  assert.equal(db.length, written);
  exposure = "PRIVATE";
  await setDeploymentExposure("u", "d1", "PUBLIC");
  assert.deepEqual(state.workload.hosts, ["shop.example.org", "x.apps.example.com"]);

  reset();
  await runtime.applyDomains(row, ["https://shop.example.org"]);
  assert.deepEqual(lastBody("PATCH").hosts, ["shop.example.org"]);
  assert.deepEqual(lastBody("PATCH").spec.edge.noindex_hosts, [], "kaldırılan ad noindex listesinde kalırsa motor 400 döner");

  await runtime.applyPreviewAuth(row, { is_http_basic_auth_enabled: true, http_basic_auth_username: "ekip", http_basic_auth_password: "gizli-parola-123" });
  const auth = state.workload.spec.edge.basic_auth;
  assert.equal(auth.username, "ekip");
  assert.ok(await (await import("bcryptjs")).default.compare("gizli-parola-123", auth.password_hash));
  assert.ok(!JSON.stringify(calls).includes("gizli-parola-123"), "düz parola motora gitmez");
  const view = await runtime.applicationView(row);
  assert.deepEqual([view.is_http_basic_auth_enabled, view.http_basic_auth_username, view.fqdn], [true, "ekip", "https://shop.example.org"]);
  await runtime.applyPreviewAuth(row, { is_http_basic_auth_enabled: false });
  assert.equal(state.workload.spec.edge.basic_auth, null);
  reset({ workload: { hosts: [] } });
  await assert.rejects(runtime.applyPreviewAuth(row, { is_http_basic_auth_enabled: true, http_basic_auth_username: "e", http_basic_auth_password: "p" }), { code: "ENGINE_NO_TRAFFIC_YET" });
  assert.deepEqual(writes(), []);
}

// Dış erişim (yönetici): motorda adres yazılır; trafik motorda değilken kapatma "yapıldı" demez.
{
  const { makePublicExposure } = await import("./internal-public-exposure.js");
  const sqls = [];
  const exposure = makePublicExposure({
    getOwner: async () => "u", findDeployment: async () => ({ ...row, public_domain: "web.app.acme.example" }), takenHosts: async () => [], coolify,
    withUser: async (_u, fn) => fn(async (text) => { sqls.push(text.join("?")); return []; }),
  });
  reset({ workload: { hosts: ["x.apps.example.com", "web.app.acme.example"] } });
  await exposure.disable("admin", "d1");
  assert.deepEqual(state.workload.hosts, ["x.apps.example.com"]);
  assert.equal(sqls.length, 1);
  reset({ workload: { hosts: [] } });
  await assert.rejects(exposure.disable("admin", "d1"), { code: "PUBLIC_EXPOSURE_UNSUPPORTED" });
  assert.equal(sqls.length, 1);
}

// Önizleme parolası rotası: trafik motorda değilken açık 409; asistan ve erişim anahtarı gizli değeri "boş" sanmaz.
{
  const { makePreviewAuth } = await import("./preview-auth.js");
  const auth = makePreviewAuth({ findDeployment: async () => row, getApplication: (_u, d) => runtime.applicationView(d), setAuth: (_u, s, d) => runtime.applyPreviewAuth(d, s), restartApplication: () => null, probe: async () => null });
  reset({ workload: { hosts: [] } });
  await assert.rejects(auth.set("u", "d1", { enabled: true, username: "ekip", password: "gizli-parola-123" }), { code: "PREVIEW_AUTH_UNAVAILABLE", status: 409 });
  const { stripEnvValues } = await import("./personal-access-tokens.js");
  const [stripped] = [stripEnvValues(await runtime.listEnvEntries(row))].flat();
  assert.equal(stripped.has_value, true);
}

// Otomatik dağıtım anahtarı yalnız panel sütunudur.
{
  reset();
  const { setAutoDeploy } = load(["setAutoDeploy"], {
    findDeployment: async () => ({ ...row, source_provider: "GITHUB" }), assertDeploymentSourceAccess: async () => {}, autoDeployToggleBlock: () => null, autoDeployBlockReason: () => null, internalGiteaCloneUrl: () => null,
  });
  await setAutoDeploy("u", "d1", true);
  assert.match(db.at(-1).sql, /auto_deploy/);
  assert.equal(db.at(-1).values[0], true);
}

// Kalıcı depolama: tek volume, ad korunarak yol değişir; kaldırma yalnız bağı koparır.
{
  reset();
  const { makeDeploymentStorage } = await import("./deployment-storage.js");
  const storage = makeDeploymentStorage({ findDeployment: async () => row, assertOperable() {}, coolify, DeployError });
  await storage.set("u", "d1", { mountPath: "/data" });
  assert.equal((await storage.set("u", "d1", { mountPath: "/veri" })).mountPath, "/veri");
  assert.deepEqual(state.workload.spec.volumes, [{ name: "dv-data", path: "/veri" }]);
  await storage.remove("u", "d1", { confirm: true });
  assert.deepEqual(state.workload.spec.volumes, []);
  assert.deepEqual(state.workload.spec.limits, { memory_mb: 256 }, "spec'in gerisi korunur");
}

// Çalışma logu arşivi motor logunu alır; ayar yedeği okunamayan değerle alınmaz.
{
  const { captureRuntimeSnapshot } = await import("./log-archive-capture.js");
  const stored = [];
  await captureRuntimeSnapshot({ ...row, id: "11111111-2222-4333-8444-555555555555" }, "pre-stop", {
    config: { enabled: true, retentionDays: 365 },
    deps: { archive: async (entry) => { stored.push(entry); return { inserted: true }; }, fetchLogs: async () => assert.fail("Coolify logu okunmaz"), fetchEngineLogs: runtime.runtimeLogs },
  });
  assert.match(stored[0].text, /satır$/);
  assert.match(readFileSync(new URL("./project-backups.js", import.meta.url), "utf8"), /value_hidden\)\) throw new ProjectBackupError/);
}
console.log("PASS: engine deployments keep panel features (env, build settings, source, push, commit, rollback, exposure, preview auth, storage, logs) and never reach Coolify");
