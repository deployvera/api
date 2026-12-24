// Motor iş yükünde hizmetin ortak kaynak havuzu (spec.cgroup_parent): bayrak kapalıyken alan hiç gitmez, açıkken Coolify ile aynı ad gider.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

process.env.SERVICE_RESOURCE_POOLS_ENABLED = "true";
process.env.COOLIFY_CGROUP_PARENT_SUPPORTED = "true";
const { deploymentResourceShare, serviceCgroupParent, servicePoolSlice } = await import("./deployment-resources.js");
const { createEngineClient, workloadBody } = await import("./engine-runtime.js");
const { __setEngineClient, applyResourceLimits } = await import("./runtime.js");
const { createEngineDatabase, syncEngineDatabasePool } = await import("./engine-databases.js");

const env = { ENGINE_RUNTIME_ENABLED: "true", ENGINE_RUNTIME_URL: "http://engine.test", ENGINE_RUNTIME_TOKEN: "belirtec" };
Object.assign(process.env, env);
const service = { id: "01234567-89AB-4def-8123-456789abcdef", cpu_limit: 2, memory_mb: 2048, disk_gb: 20 };
const slice = "deployvera-dv0123456789ab4def8123456789abcdef.slice";
assert.equal(serviceCgroupParent(service.id), slice);
assert.match(slice, /^deployvera-dv[0-9a-f]{32}\.slice$/, "motorun kabul ettiği tek biçim");
for (const state of ["READY", "ATTACHING", "ACTIVE", "ERROR"]) assert.equal(servicePoolSlice(service.id, state), slice, state);
for (const state of [null, undefined, "", "DISABLED"]) assert.equal(servicePoolSlice(service.id, state), null, String(state));

const deployment = { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", runtime: "ENGINE", engine_workload_id: "dv-aaaaaaaaaaaa", build_pack: "railpack", repo_url: "https://github.com/a/b", port: 3000 };
const database = { engine: "POSTGRESQL", engine_workload_id: "dv-0123456789ab" };
const pooled = deploymentResourceShare({ ...service, resource_pool_state: "READY" }, 1);
const alone = deploymentResourceShare(service, 1);
assert.equal(pooled.cgroupParent, slice);
assert.equal(alone.cgroupParent, undefined);

let spec = {};
const sent = [];
__setEngineClient(createEngineClient({ env, fetchImpl: async (_url, { method, body }) => {
  if (method !== "GET" && body !== "{}") sent.push(JSON.parse(body).spec);
  return new Response(JSON.stringify({ spec }), { status: 200 });
} }));
const written = async (work) => { sent.length = 0; await work(); return sent; };

// Kapalı (varsayılan): alan hiçbir yoldan gitmez; önceden yazılmış alan kaldırılır (geri dönüş yolu).
delete process.env.ENGINE_RESOURCE_POOLS_ENABLED;
assert.ok(!("cgroup_parent" in workloadBody(deployment, { cgroupParent: slice }).spec));
assert.ok(!("cgroup_parent" in (await written(() => createEngineDatabase(database, "parola", slice)))[0]));
spec = { strategy: "railpack", cgroup_parent: slice };
assert.ok(!("cgroup_parent" in (await written(() => applyResourceLimits(deployment, pooled)))[0]));
assert.deepEqual(await written(() => syncEngineDatabasePool(database, slice)), [{ strategy: "railpack" }]);

process.env.ENGINE_RESOURCE_POOLS_ENABLED = "true";
assert.equal(workloadBody(deployment, { cgroupParent: slice }).spec.cgroup_parent, slice);
assert.ok(!("cgroup_parent" in workloadBody(deployment).spec), "havuzsuz hizmet");
const created = (await written(() => createEngineDatabase(database, "parola", slice)))[0];
assert.equal(created.cgroup_parent, slice);
assert.equal(created.limits.memory_mb, 512, "veritabanının kendi sınırı değişmez");
spec = { strategy: "railpack", volumes: [{ name: "data", path: "/data" }] };
const app = (await written(() => applyResourceLimits(deployment, pooled)))[0];
assert.deepEqual([app.cgroup_parent, app.volumes], [slice, spec.volumes], "spec'in kalanı korunur");
assert.deepEqual(await written(() => syncEngineDatabasePool(database, slice)), [{ ...spec, cgroup_parent: slice }]);
// Hizmet havuzda değilse alan kalkar; değişiklik yoksa veritabanına yazılmaz (her yazma motorda sürüm sayacını artırır).
spec = { ...spec, cgroup_parent: slice };
assert.ok(!("cgroup_parent" in (await written(() => applyResourceLimits(deployment, alone)))[0]));
assert.deepEqual(await written(() => syncEngineDatabasePool(database, slice)), []);
__setEngineClient(null);

// Çağıranlar adı gerçekten geçiriyor mu.
const source = (name) => readFileSync(new URL(name, import.meta.url), "utf8");
assert.match(source("./runtime-switch.js"), /cgroupParent: servicePoolSlice\(deployment\.service_id, deployment\.service_resource_pool_state\)/);
assert.match(source("./managed-databases.js"), /createEngineDatabase\(row, password, servicePoolSlice\(service\.id, service\.resource_pool_state\)\)/);
assert.match(source("./deployments.js"), /syncEngineDatabasePool\(row, share\.cgroupParent\)/);
console.log("engine-resource-pool smoke ok");
