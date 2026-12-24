/**
 * Plana göre derleme sınırı: ücretsiz pakette DEPLOYVERA_BUILD_MEMORY/CPUS yazılır, yükseltmede silinir,
 * müşteri bu değişkenleri göremez/yazamaz/silemez. Ağ yok; Coolify env uçları sahte fetch ile taklit edilir.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  BUILD_LIMIT_ENV_KEYS,
  FREE_PLAN_ID,
  buildLimitsForService,
  deploymentResourceShare,
} from "./deployment-resources.js";

// --- Saf plan eşlemesi -------------------------------------------------------
const base = { id: "01234567-89ab-4def-8123-456789abcdef", cpu_limit: 1, memory_mb: 1024, disk_gb: 5 };
assert.deepEqual(buildLimitsForService({ ...base, plan_id: FREE_PLAN_ID }), { memory: "2g", cpus: "1" });
for (const [plan, cpus] of [["container-basic", "3"], ["container-standard", "4"], ["container-pro", "6"]]) {
  assert.deepEqual(buildLimitsForService({ ...base, plan_id: plan }), { memory: null, cpus }, plan);
}
for (const plan of ["container-future", undefined, "__proto__", "constructor"]) assert.equal(buildLimitsForService({ ...base, plan_id: plan }), null, String(plan));
assert.deepEqual(buildLimitsForService({ plan_id: "container-pro" }, { PAID_BUILD_CPUS_JSON: '{"container-pro":"6","container-future":"2.5","container-basic":"x"}' }), { memory: null, cpus: "6" });
assert.deepEqual(buildLimitsForService({ plan_id: "container-future" }, { PAID_BUILD_CPUS_JSON: '{"container-future":"2.5"}' }), { memory: null, cpus: "2.5" });
assert.deepEqual(buildLimitsForService({ plan_id: "container-basic" }, { PAID_BUILD_CPUS_JSON: '{"container-basic":"x"}' }), null);
assert.deepEqual(buildLimitsForService({ plan_id: "container-basic" }, { PAID_BUILD_CPUS_JSON: "{bad" }), { memory: null, cpus: "3" });
// Fiyatı 0 olan ücretli/hediye hizmet ve deneme ücretsiz sayılmaz (canlıda container-pro 0.00 hizmetleri var).
assert.deepEqual(buildLimitsForService({ ...base, plan_id: "container-pro", unit_price: "0.00", is_trial: true, is_complimentary_grant: true }), { memory: null, cpus: "6" });
assert.deepEqual(buildLimitsForService({ plan_id: FREE_PLAN_ID }, { FREE_BUILD_MEMORY: "1536m", FREE_BUILD_CPUS: "0.5" }), { memory: "1536m", cpus: "0.5" });
assert.deepEqual(buildLimitsForService({ plan_id: FREE_PLAN_ID }, { FREE_BUILD_MEMORY: "2g; id", FREE_BUILD_CPUS: "0" }), { memory: "2g", cpus: "1" });
assert.deepEqual(deploymentResourceShare({ ...base, plan_id: FREE_PLAN_ID }, 1).buildLimits, { memory: "2g", cpus: "1" });
assert.deepEqual(deploymentResourceShare({ ...base, plan_id: "container-pro" }, 1).buildLimits, { memory: null, cpus: "6" });
assert.ok(!("buildLimits" in deploymentResourceShare({ ...base, plan_id: "container-future" }, 1)));
assert.deepEqual([...BUILD_LIMIT_ENV_KEYS], ["DEPLOYVERA_BUILD_MEMORY", "DEPLOYVERA_BUILD_CPUS"]);

// --- Coolify env eşitleme ----------------------------------------------------
const child = `
import assert from "node:assert/strict";
process.env.COOLIFY_URL = "http://coolify.test";
process.env.COOLIFY_TOKEN = "t";
process.env.COOLIFY_SERVER_UUID = "s";
const store = new Map(); // uuid -> envs
let n = 0;
const calls = [];
globalThis.fetch = async (url, init = {}) => {
  const path = new URL(String(url)).pathname.replace(/^\\/api\\/v1/, "");
  const method = init.method || "GET";
  const body = init.body ? JSON.parse(init.body) : undefined;
  calls.push({ method, path, body });
  const app = path.match(/^\\/applications\\/([^/]+)(\\/envs)?(?:\\/([^/]+))?$/);
  const envs = store.get(app[1]) ?? store.set(app[1], []).get(app[1]);
  const ok = (data) => new Response(JSON.stringify(data), { status: 200 });
  if (!app[2]) return ok({ uuid: app[1] });
  if (method === "GET") return ok(envs);
  if (method === "POST") {
    if (envs.some((e) => e.key === body.key && !e.is_preview)) return new Response("{}", { status: 409 });
    envs.push({ uuid: "e" + ++n, key: body.key, value: body.value, is_buildtime: body.is_buildtime, is_runtime: body.is_runtime, is_preview: false });
    envs.push({ uuid: "p" + ++n, key: body.key, value: body.value, is_buildtime: body.is_buildtime, is_runtime: body.is_runtime, is_preview: true });
    return ok({ uuid: "e" + n });
  }
  if (method === "PATCH") {
    for (const e of envs.filter((x) => x.key === body.key)) Object.assign(e, { value: body.value, is_buildtime: body.is_buildtime, is_runtime: body.is_runtime });
    return ok({});
  }
  if (method === "DELETE") { store.set(app[1], envs.filter((e) => e.uuid !== app[3])); return ok({}); }
  throw new Error("unexpected " + method + " " + path);
};
const coolify = await import("./coolify.js");
const free = { memory: "2g", cpus: "1" };
const live = (uuid) => store.get(uuid).filter((e) => !e.is_preview).map((e) => [e.key, e.value, e.is_buildtime, e.is_runtime]);

// Ücretsiz: iki değişken yazılır, build/runtime ortamına girmez.
assert.deepEqual(await coolify.syncBuildLimitEnvs("app", free), ["DEPLOYVERA_BUILD_MEMORY", "DEPLOYVERA_BUILD_CPUS"]);
assert.deepEqual(live("app"), [["DEPLOYVERA_BUILD_MEMORY", "2g", false, false], ["DEPLOYVERA_BUILD_CPUS", "1", false, false]]);
// Idempotent: ikinci çağrı yazmaz.
calls.length = 0;
assert.deepEqual(await coolify.syncBuildLimitEnvs("app", free), []);
assert.ok(calls.every((c) => c.method === "GET"), JSON.stringify(calls));
// Değer değişirse güncellenir (409 -> PATCH).
assert.deepEqual(await coolify.syncBuildLimitEnvs("app", { memory: "1g", cpus: "1" }), ["DEPLOYVERA_BUILD_MEMORY"]);
assert.equal(live("app")[0][1], "1g");
// Kuru çalışma: değişecekleri bildirir, yazmaz.
calls.length = 0;
assert.deepEqual(await coolify.syncBuildLimitEnvs("app", null, { dryRun: true }), ["DEPLOYVERA_BUILD_MEMORY", "DEPLOYVERA_BUILD_CPUS"]);
assert.ok(calls.every((c) => c.method === "GET"));
// Yükseltme: sınır null -> değişkenler (önizleme kopyaları dahil) silinir, başka değişkene dokunulmaz.
store.get("app").push({ uuid: "keep", key: "NODE_ENV", value: "production", is_preview: false });
assert.deepEqual(await coolify.syncBuildLimitEnvs("app", null), ["DEPLOYVERA_BUILD_MEMORY", "DEPLOYVERA_BUILD_CPUS"]);
assert.deepEqual(store.get("app").map((e) => e.key), ["NODE_ENV"]);
// Ücretli uygulamada silinecek bir şey yok: yalnız GET.
calls.length = 0;
assert.deepEqual(await coolify.syncBuildLimitEnvs("app", null), []);
assert.ok(calls.every((c) => c.method === "GET"));
// Ücretli: yalnız CPU yazılır, bellek değişkeni (varsa) silinir.
const paid = { memory: null, cpus: "4" };
assert.deepEqual(await coolify.syncBuildLimitEnvs("app", paid), ["DEPLOYVERA_BUILD_CPUS"]);
assert.deepEqual(live("app").filter((e) => e[0] !== "NODE_ENV"), [["DEPLOYVERA_BUILD_CPUS", "4", false, false]]);
assert.deepEqual(await coolify.syncBuildLimitEnvs("app", paid), []);
// Düşüş (paid -> free) geri yazar.
assert.deepEqual(await coolify.syncBuildLimitEnvs("app", free), ["DEPLOYVERA_BUILD_MEMORY", "DEPLOYVERA_BUILD_CPUS"]);

// setApplicationResourceLimits: sınırlar PATCH edilir ve plan değişkenleri eşitlenir; eşitleme hatası planı bozmaz.
const share = { cpus: 1, memoryMb: 1024, diskGb: 5, resourcePool: false, diskPool: false };
await coolify.setApplicationResourceLimits("limits-free", { ...share, buildLimits: free });
assert.deepEqual(live("limits-free").map((e) => e[0]), ["DEPLOYVERA_BUILD_MEMORY", "DEPLOYVERA_BUILD_CPUS"]);
await coolify.setApplicationResourceLimits("limits-free", share);
assert.deepEqual(live("limits-free"), []);
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => (new URL(String(url)).pathname.endsWith("/envs") ? new Response("{}", { status: 400 }) : realFetch(url, init));
const warn = console.warn; let warned = 0; console.warn = () => { warned++; };
await coolify.setApplicationResourceLimits("limits-broken", { ...share, buildLimits: free });
console.warn = warn;
assert.equal(warned, 1);
console.log("ok");
`;
const run = spawnSync(process.execPath, ["--input-type=module", "-e", child], {
  cwd: fileURLToPath(new URL(".", import.meta.url)), encoding: "utf8", env: { ...process.env, NODE_ENV: "test" },
});
assert.equal(run.status, 0, run.stdout + run.stderr);
assert.match(run.stdout, /ok/);

// --- Müşteri yüzeyi: görünmez, yazılamaz, silinemez --------------------------
import { readFileSync } from "node:fs";
const source = readFileSync(new URL("./deployments.js", import.meta.url), "utf8");
assert.match(source, /!env\.is_preview && !isBuildLimitKey\(env\.key\)/, "listEnv hides the keys");
assert.match(source, /if \(isBuildLimitKey\(key\)\) throw new DeployError\("ENV_KEY_RESERVED"/, "setEnvVar rejects the keys");
assert.match(source, /reason: "RESERVED_KEY"/, "setEnvBulk skips the keys");
assert.match(source, /env\.uuid === envUuid && !isBuildLimitKey\(env\.key\)/, "removeEnvVar cannot delete the keys");
assert.match(source, /resourceShare\.buildLimits[\s\S]{0,200}syncBuildLimitEnvs\(appUuid, resourceShare\.buildLimits\)/, "create path writes the limits before the first build");
console.log("build limits smoke ok");
