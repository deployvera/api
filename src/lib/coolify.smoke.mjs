/**
 * Modüller arası çağrı yüzeyi denetimi.
 *
 * `deployments.js`, coolify istemcisini `coolify.X()` biçiminde çağırıyor.
 * JavaScript bunu çalışma anına kadar denetlemediği için, istemcide bir
 * fonksiyon silindiğinde hata ancak kullanıcı düğmeye bastığında ortaya
 * çıkıyor — nitekim `triggerDeploy` bir düzenleme sırasında silindi ve
 * "Yeniden dağıt" düğmesi bozuldu.
 *
 * Bu denetim çağrı yerlerini kaynaktan okuyup her birinin karşılığının
 * gerçekten dışa aktarıldığını doğruluyor. `npm test` ile çalışır.
 */
import assert from "node:assert/strict";
import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import { runInNewContext } from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
/**
 * Yorumlar ve import satırları elenmeli: hem `from "./coolify.js"` hem de
 * bir açıklamada geçen "bkz. coolify.js" kalıba uyuyor ve yanlış alarm
 * üretiyor.
 */
const source = ["deployments.js", "managed-databases.js"]
  .map((file) => readFileSync(join(here, file), "utf8"))
  .join("\n")
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .split("\n")
  .filter((line) => {
    const trimmed = line.trimStart();
    return !trimmed.startsWith("import") && !trimmed.startsWith("//");
  })
  .join("\n");
const client = await import("./coolify.js");

const envSource = readFileSync(join(here, "coolify.js"), "utf8")
  .match(/export (async function setResourceEnv[\s\S]*?)\nexport const listResourceEnvs/)[1];
for (const status of [null, 409, 403]) {
  const methods = [];
  const setEnv = runInNewContext(`(${envSource})`, {
    resourcePath: client.resourcePath,
    request: async (path, options) => {
      assert.equal(path, "/applications/candidate/envs");
      assert.equal(options.body.key, "NIXPACKS_NODE_VERSION");
      assert.equal(options.body.value, "22");
      methods.push(options.method);
      if (options.method === "POST" && status) throw Object.assign(new Error("env write"), { status });
      return "saved";
    },
  });
  if (status === 403) {
    await assert.rejects(setEnv("APPLICATION", "candidate", "NIXPACKS_NODE_VERSION", "22"), { status: 403 });
  } else {
    assert.equal(await setEnv("APPLICATION", "candidate", "NIXPACKS_NODE_VERSION", "22"), "saved");
  }
  assert.deepEqual(methods, status === 409 ? ["POST", "PATCH"] : ["POST"]);
}

for (const status of ["running", "running:healthy", "running:unknown", "healthy", "live", " RUNNING:HEALTHY "]) {
  assert.equal(client.applicationIsRunning({ status }), true, status);
  assert.equal(client.applicationIsRunning({ application_status: status }), true, status);
}
for (const status of ["", "exited", "stopped", "starting", "unhealthy", "running:unhealthy", "running:starting", "running:unknown:bad"]) {
  assert.equal(client.applicationIsRunning({ status }), false, status);
}
assert.equal(client.applicationIsRunning(null), false);

if (client.resourcePath("APPLICATION", "app-1") !== "/applications/app-1") {
  console.error("✗ application kaynak yolu yanlış");
  process.exit(1);
}
if (client.resourcePath("SERVICE", "service-1") !== "/services/service-1") {
  console.error("✗ compose service kaynak yolu yanlış");
  process.exit(1);
}
if (client.resourcePath("DATABASE", "db-1") !== "/databases/db-1") {
  console.error("✗ database kaynak yolu yanlış");
  process.exit(1);
}

const nginxAccess =
  '10.0.2.3 - - [11/Sep/2026:18:54:55 +0000] "GET / HTTP/1.1" 200 12 "-" "agent" "81.2.69.160"';
const annotated = client.annotateVisitorIp(nginxAccess);
if (!annotated.startsWith("[client_ip=81.2.69.160] 10.0.2.3 ")) {
  console.error("✗ Nginx gerçek ziyaretçi IP etiketi üretilemedi");
  process.exit(1);
}
const forwardedChain = `${nginxAccess.slice(0, -15)}1.2.3.4, 81.2.69.160\"`;
if (client.annotateVisitorIp(forwardedChain) !== forwardedChain) {
  console.error("✗ güvenilmeyen X-Forwarded-For zinciri etiketlendi");
  process.exit(1);
}

const used = [...source.matchAll(/coolify\.([a-zA-Z_$][\w$]*)/g)].map((m) => m[1]);
const missing = [...new Set(used)].filter((name) => client[name] === undefined);

if (missing.length > 0) {
  console.error(`✗ coolify.js içinde eksik dışa aktarım: ${missing.join(", ")}`);
  process.exit(1);
}

const previousDiskQuotaFlag = process.env.CUSTOMER_DISK_QUOTA_ENABLED;
const previousSecurityOptFlag = process.env.COOLIFY_SECURITY_OPT_SUPPORTED;
const previousResourcePoolsFlag = process.env.SERVICE_RESOURCE_POOLS_ENABLED;
const previousCgroupParentFlag = process.env.COOLIFY_CGROUP_PARENT_SUPPORTED;
process.env.CUSTOMER_DISK_QUOTA_ENABLED = "false";
process.env.COOLIFY_SECURITY_OPT_SUPPORTED = "false";
const disabledLimits = client.buildResourceLimits(1, 512, 10);
if (disabledLimits.custom_labels !== undefined) {
  console.error("✗ disk kotası feature flag kapalıyken etkinleşti");
  process.exit(1);
}
if (disabledLimits.custom_docker_run_options.includes("--security-opt")) {
  console.error("✗ doğrulanmamış Coolify parser'ına security-opt gönderildi");
  process.exit(1);
}
for (const requiredOption of ["--init"]) {
  if (!disabledLimits.custom_docker_run_options.includes(requiredOption)) {
    console.error(`✗ varsayılan konteyner koruması eksik: ${requiredOption}`);
    process.exit(1);
  }
}
process.env.COOLIFY_SECURITY_OPT_SUPPORTED = "true";
const patchedParserLimits = client.buildResourceLimits(1, 512, 10);
if (!patchedParserLimits.custom_docker_run_options.includes("--security-opt=no-new-privileges:true")) {
  console.error("✗ doğrulanmış Coolify parser'ında security-opt etkinleşmedi");
  process.exit(1);
}
process.env.CUSTOMER_DISK_QUOTA_ENABLED = "true";
const enabledLimits = client.buildResourceLimits(1, 512, 10);
if (enabledLimits.custom_labels !== undefined || enabledLimits.custom_docker_run_options.includes("--label")) {
  console.error("✗ Coolify proxy etiketleri disk kotası için ezilmemeli");
  process.exit(1);
}
const invalidLimits = client.buildResourceLimits(1, 512, "10.5");
if (invalidLimits.custom_labels !== undefined || invalidLimits.custom_docker_run_options.includes("--label")) {
  console.error("✗ geçersiz disk kotası payload'a eklendi");
  process.exit(1);
}

process.env.SERVICE_RESOURCE_POOLS_ENABLED = "true";
process.env.COOLIFY_CGROUP_PARENT_SUPPORTED = "true";
const cgroupParent = "deployvera-dv0123456789abcdef0123456789abcdef.slice";
const pooledLimits = client.buildResourceLimits(4, 8192, 120, {
  resourcePool: true,
  cgroupParent,
});
if (!pooledLimits.custom_docker_run_options.includes(`--cgroup-parent=${cgroupParent}`)) {
  console.error("✗ hizmet kaynak havuzu parent cgroup seçeneğine çevrilemedi");
  process.exit(1);
}
assert.throws(
  () => client.buildResourceLimits(4, 8192, 120, {
    resourcePool: true,
    cgroupParent: "../../system.slice",
  }),
  /Invalid service cgroup parent/,
);

const dynamicMode = client.buildApplicationMode({ buildPack: "nixpacks", port: 3000 });
if (dynamicMode.ports_exposes !== "3000" || dynamicMode.is_static !== undefined) {
  console.error("✗ dinamik Nixpacks uygulaması statik moda çevrildi");
  process.exit(1);
}
const staticSpaMode = client.buildApplicationMode({
  buildPack: "nixpacks",
  port: 3000,
  isStatic: true,
  isSpa: true,
  publishDirectory: "/dist",
});
if (
  staticSpaMode.ports_exposes !== "80" ||
  staticSpaMode.is_static !== true ||
  staticSpaMode.is_spa !== true ||
  staticSpaMode.publish_directory !== "/dist" ||
  staticSpaMode.static_image !== "nginx:alpine"
) {
  console.error("✗ statik SPA için Coolify ayarları eksik üretildi");
  process.exit(1);
}

const copiedSettings = client.applicationBuildSettings({
  build_pack: "nixpacks", ports_exposes: "8080", is_static: false,
});
if (copiedSettings.port !== 8080 || copiedSettings.isStatic !== false) {
  console.error("✗ kaynak geçişi uygulamanın dinamik derleme ayarını kopyalamadı");
  process.exit(1);
}
const copiedStaticSettings = client.applicationBuildSettings({
  build_pack: "nixpacks", is_static: true, is_spa: true, publish_directory: "/dist",
});
if (copiedStaticSettings.port !== 80 || !copiedStaticSettings.isStatic || !copiedStaticSettings.isSpa) {
  console.error("✗ kaynak geçişi statik uygulama ayarını kopyalamadı");
  process.exit(1);
}

const metadata = client.applicationMetadata({
  fqdn: "https://demo.deployvera.com/, not-a-url",
  settings: { is_auto_deploy_enabled: true },
});
if (metadata.domain !== "https://demo.deployvera.com" || metadata.autoDeploy !== true) {
  console.error("✗ Coolify uygulama metadatası normalize edilemedi");
  process.exit(1);
}
if (metadata.domains.length !== 1 || metadata.domains[0] !== "https://demo.deployvera.com") {
  console.error("✗ Coolify alan adı listesi normalize edilemedi");
  process.exit(1);
}
const invalidMetadata = client.applicationMetadata({
  fqdn: "javascript:alert(1)",
  settings: { is_auto_deploy_enabled: "true" },
});
if (invalidMetadata.domain !== undefined || invalidMetadata.autoDeploy !== undefined) {
  console.error("✗ geçersiz Coolify uygulama metadatası kabul edildi");
  process.exit(1);
}

// Source location: sent only when provided, Dockerfile path only for the Dockerfile build method.
assert.deepEqual(client.buildApplicationMode({ buildPack: "nixpacks", port: 3000 }), { ports_exposes: "3000" });
assert.deepEqual(
  client.buildApplicationMode({ buildPack: "nixpacks", port: 3000, baseDirectory: "/apps/api", dockerfileLocation: "/Dockerfile.x" }),
  { ports_exposes: "3000", base_directory: "/apps/api" },
  "Dockerfile path is not sent for non-Dockerfile build methods",
);
assert.deepEqual(
  client.buildApplicationMode({ buildPack: "dockerfile", port: 8080, baseDirectory: "/services/web", dockerfileLocation: "/docker/Dockerfile" }),
  { ports_exposes: "8080", base_directory: "/services/web", dockerfile_location: "/docker/Dockerfile" },
);
assert.deepEqual(
  client.buildApplicationMode({ buildPack: "nixpacks", port: 3000, isStatic: true, publishDirectory: "/dist", baseDirectory: "/site" }).base_directory,
  "/site", "static sites keep the base directory",
);
const readBack = client.applicationBuildSettings({ build_pack: "dockerfile", ports_exposes: "8080", base_directory: "/services/web", dockerfile_location: "/docker/Dockerfile" });
assert.equal(readBack.baseDirectory, "/services/web");
assert.equal(readBack.dockerfileLocation, "/docker/Dockerfile");
const readDefaults = client.applicationBuildSettings({ build_pack: "nixpacks", ports_exposes: "3000" });
assert.equal(readDefaults.baseDirectory, "/");
assert.equal(readDefaults.dockerfileLocation, "/Dockerfile");
const postgres = client.buildManagedDatabasePayload({
  projectUuid: "project", name: "db-app", databaseName: "app",
  username: "deployvera", password: "secret", engine: "POSTGRESQL",
});
if (
  postgres.project_uuid !== "project" || postgres.is_public !== false ||
  postgres.instant_deploy !== false || postgres.postgres_db !== "app" ||
  postgres.postgres_password !== "secret"
) {
  console.error("✗ PostgreSQL oluşturma yükü güvenli biçimde üretilemedi");
  process.exit(1);
}
const mongodb = client.buildManagedDatabasePayload({
  projectUuid: "project", name: "db-app", databaseName: "app",
  username: "deployvera", password: "secret", engine: "MONGODB",
});
if (
  mongodb.is_public !== false || mongodb.mongo_initdb_root_username !== "deployvera" ||
  mongodb.mongo_initdb_root_password !== undefined || mongodb.postgres_db !== undefined
) {
  console.error("✗ MongoDB oluşturma yükü güvenli biçimde üretilemedi");
  process.exit(1);
}
const redis = client.buildManagedDatabasePayload({
  projectUuid: "project", name: "cache-app", databaseName: "cache",
  username: "default", password: "secret", engine: "REDIS",
});
if (
  redis.project_uuid !== "project" || redis.is_public !== false || redis.instant_deploy !== false ||
  redis.redis_password !== "secret" || redis.limits_memory === undefined ||
  redis.postgres_password !== undefined || redis.mysql_password !== undefined ||
  redis.mongo_initdb_root_username !== undefined
) {
  console.error("✗ Redis oluşturma yükü güvenli biçimde üretilemedi");
  process.exit(1);
}
const databasePaths = { POSTGRESQL: "postgresql", MONGODB: "mongodb", MYSQL: "mysql", REDIS: "redis" };
for (const [engine, path] of Object.entries(databasePaths)) {
  if (client.managedDatabaseApiPath(engine) !== path) {
    console.error(`✗ ${engine} için Coolify veritabanı yolu yanlış`);
    process.exit(1);
  }
}
let unknownEnginePath = false;
try { client.managedDatabaseApiPath("MARIADB"); } catch { unknownEnginePath = true; }
if (!unknownEnginePath) {
  console.error("✗ desteklenmeyen veritabanı motoru için yol üretildi");
  process.exit(1);
}
const redisPatch = client.managedDatabaseCredentialsPatch({ engine: "REDIS", databaseName: "cache", username: "default", password: "secret" });
if (JSON.stringify(redisPatch) !== JSON.stringify({ redis_password: "secret" })) {
  console.error("✗ Redis parola güncellemesi yalnız redis_password göndermeli");
  process.exit(1);
}
const pooledPostgres = client.buildManagedDatabasePayload({
  projectUuid: "project", name: "db-pooled", databaseName: "app",
  username: "deployvera", password: "secret", engine: "POSTGRESQL",
  cpus: 4, memoryMb: 8192, resourcePool: true, cgroupParent,
});
if (
  pooledPostgres.limits_cpus !== "4" || pooledPostgres.limits_memory !== "8192M" ||
  pooledPostgres.limits_memory_swap !== "8192M" ||
  pooledPostgres.custom_docker_run_options !== `--cgroup-parent=${cgroupParent}`
) {
  console.error("✗ yönetilen veritabanı hizmet kaynak havuzuna bağlanamadı");
  process.exit(1);
}

const previousInternalMode = process.env.INTERNAL_MODE; // production wording: pin, independent of the ambient mode
process.env.INTERNAL_MODE = "false";
if (client.managedDomainFor("example-app", "apps.deployvera.com") !== "https://example-app.apps.deployvera.com") {
  console.error("✗ yönetilen müşteri alan adı HTTPS olarak üretilmedi");
  process.exit(1);
}
if (client.managedDomainFor("example-app", "") !== null) {
  console.error("✗ taban alan adı yokken müşteri alan adı üretildi");
  process.exit(1);
}
if (previousInternalMode === undefined) delete process.env.INTERNAL_MODE;
else process.env.INTERNAL_MODE = previousInternalMode;
if (previousDiskQuotaFlag === undefined) delete process.env.CUSTOMER_DISK_QUOTA_ENABLED;
else process.env.CUSTOMER_DISK_QUOTA_ENABLED = previousDiskQuotaFlag;
if (previousSecurityOptFlag === undefined) delete process.env.COOLIFY_SECURITY_OPT_SUPPORTED;
else process.env.COOLIFY_SECURITY_OPT_SUPPORTED = previousSecurityOptFlag;
if (previousResourcePoolsFlag === undefined) delete process.env.SERVICE_RESOURCE_POOLS_ENABLED;
else process.env.SERVICE_RESOURCE_POOLS_ENABLED = previousResourcePoolsFlag;
if (previousCgroupParentFlag === undefined) delete process.env.COOLIFY_CGROUP_PARENT_SUPPORTED;
else process.env.COOLIFY_CGROUP_PARENT_SUPPORTED = previousCgroupParentFlag;

const githubApps = [
  { uuid: "template", app_id: 42, installation_id: 100 },
  { uuid: "customer", app_id: 42, installation_id: 200 },
  { uuid: "other-app", app_id: 99, installation_id: 200 },
];
const matchedSource = client.findGitHubSource(githubApps, "template", 200);
if (matchedSource.template?.uuid !== "template" || matchedSource.source?.uuid !== "customer") {
  console.error("✗ installation için doğru Coolify GitHub kaynağı seçilemedi");
  process.exit(1);
}
const legacyInstallation = client.findApplicationGitHubInstallation(
  { source_id: 2 },
  [{ id: 1, installation_id: 100 }, { id: 2, installation_id: 200 }],
);
if (legacyInstallation !== "200") {
  console.error("✗ eski uygulamanın Coolify installation bağı çözülemedi");
  process.exit(1);
}
if (client.findApplicationGitHubInstallation({ source_id: null }, githubApps) !== null) {
  console.error("✗ kaynaksız uygulamaya GitHub installation bağı atandı");
  process.exit(1);
}
const sourcePayload = client.buildGitHubSourcePayload(
  {
    app_id: 42,
    client_id: "client-id",
    client_secret: "client-secret",
    webhook_secret: "webhook-secret",
    html_url: "https://github.com",
    api_url: "https://api.github.com",
    private_key_id: 7,
  },
  "private-key-uuid",
  200,
);
if (
  sourcePayload.installation_id !== 200 ||
  sourcePayload.app_id !== 42 ||
  sourcePayload.private_key_uuid !== "private-key-uuid" ||
  sourcePayload.client_secret !== "client-secret"
) {
  console.error("✗ installation'a özel Coolify GitHub kaynak payload'ı üretilemedi");
  process.exit(1);
}

const updateSource = readFileSync(join(here, "deployments.js"), "utf8")
  .match(/export (async function updateDeployment[\s\S]*?)\n\/\*\*/)[1];
for (const scenario of [
  { provider: "PUBLIC", repo: "https://github.com/TailGrids/tailgrids.git" },
  { provider: "PUBLIC", repo: "https://github.com/example/old", branch: "develop" },
  { provider: "GITHUB", repo: "https://github.com/TailGrids/tailgrids.git", installation: "200" },
  { provider: "GITHUB", repo: "https://github.com/TailGrids/tailgrids.git", installation: "201", blocked: true },
  { provider: "GITHUB", repo: "https://github.com/example/old", nameOnly: true },
]) {
  const deployment = {
    id: "deployment", name: "Old", repo_url: "https://github.com/example/old",
    branch: "main", source_provider: scenario.provider, source_installation_id: "200",
    coolify_app_uuid: "app", status: "FAILED",
  };
  const writes = [];
  const actingChecks = [];
  let dbWrites = 0;
  const update = runInNewContext(`(${updateSource})`, {
    isEngine: () => false,
    authenticatedResourceActor: () => "actual-actor",
    // Bulgu 8: gerçek işlemi yapan kullanıcı da (sahibe ek olarak) doğrulanır.
    assertActingUserRepositoryAccess: async (provider, owner, url) => { actingChecks.push([provider, owner, url]); },
    URL,
    findDeployment: async () => deployment,
    normalizeDeploymentName: value => value,
    normalizeRepoUrl: value => value,
    normalizeBranch: value => value,
    repositoryCloneUrl: value => value,
    installationId: value => String(value),
    internalGiteaCloneUrl: () => null,
    github: {
      assertRepositoryAccess: async (actor) => { assert.equal(actor, "user", "Coolify bağlaması için sahip kurulumu"); return { installationId: scenario.installation }; },
      GitHubError: class extends Error {},
    },
    coolify: {
      applicationGitHubInstallationId: async () => "200",
      setApplicationSource: async (uuid, options) => {
        assert.equal(uuid, "app");
        // The live Coolify PATCH schema rejects this field, including null.
        assert.equal(Object.hasOwn(options, "githubAppUuid"), false);
        writes.push(options);
      },
    },
    withUser: async (_userId, fn) => fn(() => { dbWrites++; }),
    DeployError: class extends Error {
      constructor(code, message) { super(message); this.code = code; }
    },
  });
  const input = { name: "Updated", repoUrl: scenario.repo, branch: scenario.branch ?? "main" };
  if (scenario.blocked) {
    await assert.rejects(update("user", "deployment", input), { code: "REPOSITORY_CHANGE_UNSUPPORTED" });
    assert.equal(writes.length, 0);
    assert.equal(dbWrites, 0);
  } else {
    await update("user", "deployment", input);
    if (scenario.provider === "GITHUB" && (scenario.repo !== deployment.repo_url || scenario.branch)) {
      assert.equal(actingChecks.length, 1, "repo/dal değişiminde actor da doğrulanır");
      assert.equal(actingChecks[0][1], "user");
    }
    assert.equal(dbWrites, 1);
    assert.equal(writes.length, scenario.nameOnly ? 0 : 1);
    if (scenario.provider === "GITHUB" && !scenario.nameOnly) assert.equal(writes[0].repoUrl, "TailGrids/tailgrids");
    if (scenario.branch) assert.equal(writes[0].branch, "develop");
  }
}

console.log(`✓ ${new Set(used).size} çağrı yerinin tamamı ve depo güncelleme akışı karşılanıyor`);

assert.equal(client.applicationBuildSettings({settings:{is_static:true,is_spa:true},ports_exposes:"80",publish_directory:"/dist"}).isStatic,true);

// Rollback için yalnız bir önceki sürümün imajı saklanır; daha eskileri
// Coolify'ın gece temizliği siler. Her uygulama oluşturma çağrısı bunu gönderir.
assert.equal(client.ROLLBACK_IMAGES_TO_KEEP, 1);
{
  const coolifySource = readFileSync(join(here, "coolify.js"), "utf8");
  for (const path of ["/applications/public", "/applications/private-github-app", "/applications/private-deploy-key"]) {
    const start = coolifySource.indexOf(`request("${path}"`);
    assert.ok(start > 0, `${path} create call missing`);
    const body = coolifySource.slice(start, coolifySource.indexOf("\n  });", start));
    assert.match(body, /docker_images_to_keep: ROLLBACK_IMAGES_TO_KEEP/, `${path} must send docker_images_to_keep`);
  }
}
console.log("✓ yeni uygulamalar yalnız bir önceki sürümün imajını saklar");
// Limit değişiklikleri (PATCH) saklama sayısını da 1'de tutmalı; aksi halde plan değişimi 2'ye çeker.
assert.equal(client.buildResourceLimits(1, 512, 10).docker_images_to_keep, client.ROLLBACK_IMAGES_TO_KEEP);
{
  const coolifySource = readFileSync(join(here, "coolify.js"), "utf8");
  const start = coolifySource.indexOf("export async function setApplicationResourceLimits(");
  assert.ok(start > 0, "setApplicationResourceLimits missing");
  const body = coolifySource.slice(start, coolifySource.indexOf("\n  });", start));
  assert.match(body, /limits = buildResourceLimits\(/, "limits must come from buildResourceLimits");
  assert.match(body, /\.\.\.limits,/, "limits PATCH must spread the buildResourceLimits result");
}
console.log("✓ limit değişiklikleri de yalnız bir önceki sürümün imajını saklar");
