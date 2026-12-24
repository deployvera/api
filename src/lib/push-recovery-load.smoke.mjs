/**
 * Push telafi döngüsünün Coolify yükü: /github-apps önbelleği, tur başına tek
 * /applications çağrısı (getApplication yok), bilinen HEAD için Coolify'a sorma yok,
 * varsayılan 300 sn aralık ve tek-replika kilidi. Ağ yok; fetch sahte.
 */
import { appSource } from "./app-source.test-helper.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";

process.env.COOLIFY_URL = "http://coolify.test";
process.env.COOLIFY_TOKEN = "t";
process.env.COOLIFY_SERVER_UUID = "s";
const calls = [];
globalThis.fetch = async (url, init) => {
  const path = new URL(String(url)).pathname.replace("/api/v1", "");
  calls.push(`${init.method} ${path}`);
  const body = path === "/github-apps" ? [{ id: 7, installation_id: 555 }]
    : path === "/applications" ? [{ uuid: "a1", source_id: 7 }, { uuid: "a2", source_id: 7 }]
    : { uuid: path.split("/").pop(), source_id: 7 };
  return new Response(JSON.stringify(body), { status: 200 });
};
const coolify = await import("./coolify.js");
const count = (p) => calls.filter((c) => c === p).length;

const apps = await coolify.listApplications();
await coolify.listApplications();
assert.equal(count("GET /applications"), 1, "liste önbellekten");
for (const app of apps) assert.equal(await coolify.applicationGitHubInstallationId(app.uuid, { application: app }), "555");
assert.equal(count("GET /github-apps"), 1, "/github-apps 5 dk önbellekte");
assert.equal(calls.filter((c) => c.startsWith("GET /applications/")).length, 0, "listeden gelen nesneyle getApplication yok");

// Listede olmayan uygulama için eski yola düşer.
assert.equal(await coolify.applicationGitHubInstallationId("zz"), "555");
assert.equal(count("GET /applications/zz"), 1);
assert.equal(count("GET /github-apps"), 1);

// Önbellekteki listede kaynak (id 9) yoksa bir kez taze çekilir.
calls.length = 0;
globalThis.fetch = async (url, init) => {
  const path = new URL(String(url)).pathname.replace("/api/v1", "");
  calls.push(`${init.method} ${path}`);
  return new Response(JSON.stringify([{ id: 9, installation_id: 777 }]), { status: 200 });
};
assert.equal(await coolify.applicationGitHubInstallationId("n", { application: { uuid: "n", source_id: 9 } }), "777");

// Kaynak düzeni: aralık, kilit, bilinen HEAD atlaması.
const index = appSource;
assert.match(index, /AUTO_DEPLOY_RECOVERY_INTERVAL_MS,\s*300_000,\s*30_000/);
assert.match(index, /runExclusiveTick\(redisClient, "github-push-recovery", AUTO_DEPLOY_RECOVERY_INTERVAL_MS/);
const dep = fs.readFileSync(new URL("./deployments.js", import.meta.url), "utf8");
const fn = dep.slice(dep.indexOf("export async function recoverMissedGitHubPushes"), dep.indexOf("// Gitea deposuna imzalı"));
assert.ok(fn.indexOf("recovery-known") < fn.indexOf("listApplicationDeployments"), "bilinen HEAD kontrolü geçmiş sorgusundan önce");
assert.match(fn, /coolify\.listApplications\(\)/);
assert.doesNotMatch(fn, /getApplication\(/);
assert.match(fn, /github:deploy-reconcile:/, "Redis kuyruk kilidi korunur");
const disable = dep.slice(dep.indexOf("export async function disableNativeManagedAutoDeploy"), dep.indexOf("export async function reauthorizeLegacyGitHubDeployments"));
assert.match(disable, /deploy:native-autodeploy-off:/, "açılışta doğrulanmış uygulamalar Redis'ten atlanır");
assert.ok(disable.indexOf("redisClient.get(verifiedKey)") < disable.indexOf("setApplicationAutoDeploy"));
console.log("push-recovery-load smoke ok");
