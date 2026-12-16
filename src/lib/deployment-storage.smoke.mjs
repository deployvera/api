import assert from "node:assert/strict";
import { makeDeploymentStorage, parseMountPath, storageEnabled, DEFAULT_MOUNT_PATH } from "./deployment-storage.js";

class DeployError extends Error { constructor(code, message) { super(message); this.code = code; } }

// Yol doğrulama: geçerli, normalize edilen ve reddedilenler.
for (const [input, want] of [["/app/data", "/app/data"], ["/data/", "/data"], [" /var/lib/myapp ", "/var/lib/myapp"], ["/app/data/uploads.v2", "/app/data/uploads.v2"]]) {
  assert.deepEqual(parseMountPath(input), { mountPath: want }, input);
}
for (const bad of ["", "app/data", "/app/../etc", "/app/./data", "/app//data", "/app/da ta", "/app/data;rm", "/app/$HOME", "/a/" + "b".repeat(130), null, 5, {}])
  assert.equal(parseMountPath(bad).error?.startsWith("STORAGE_PATH"), true, String(bad));
for (const forbidden of ["/", "/app", "/etc", "/etc/ssl", "/proc", "/usr/local", "/var/run/docker.sock", "/var/lib/docker/x", "/root", "/tmp", "/home", "/workspace"])
  assert.equal(parseMountPath(forbidden).error, "STORAGE_PATH_FORBIDDEN", forbidden);
// Benzer ama izinli adlar (ön ek eşleşmesi değil, dizin sınırı).
for (const ok of ["/usrdata", "/etcetera", "/run2", "/home/app", "/var/lib/mysql", "/data"]) assert.equal(parseMountPath(ok).mountPath, ok, ok);

assert.equal(storageEnabled({}), false);
assert.equal(storageEnabled({ DEPLOYMENT_STORAGE_ENABLED: "1" }), false);
assert.equal(storageEnabled({ DEPLOYMENT_STORAGE_ENABLED: "TRUE" }), true);

const deployments = {
  own: { id: "own", coolify_app_uuid: "app1", coolify_resource_kind: "APPLICATION", service_status: "ACTIVE" },
  compose: { id: "compose", coolify_app_uuid: "app2", build_pack: "dockercompose", service_status: "ACTIVE" },
  db: { id: "db", coolify_app_uuid: "db1", coolify_resource_kind: "DATABASE", service_status: "ACTIVE" },
  adopted: { id: "adopted", coolify_app_uuid: "app3", adopted: true, service_status: "ACTIVE" },
  suspended: { id: "suspended", coolify_app_uuid: "app4", service_status: "SUSPENDED" },
};
let storages = [];
const calls = [];
const coolify = {
  listApplicationStorages: async () => ({ persistent_storages: storages, file_storages: [] }),
  createApplicationStorage: async (uuid, input) => { calls.push(["create", uuid, input]); storages = [...storages, { uuid: `s${calls.length}`, name: `${uuid}-${input.name}`, mount_path: input.mountPath }]; },
  deleteApplicationStorage: async (uuid, id) => { calls.push(["delete", uuid, id]); storages = storages.filter(item => item.uuid !== id); },
};
let flag = true;
const service = makeDeploymentStorage({
  DeployError, coolify, enabled: () => flag,
  findDeployment: async (user, id) => (user === "owner" ? deployments[id] : null),
  assertOperable: deployment => { if (deployment.service_status !== "ACTIVE") throw new DeployError("SERVICE_SUSPENDED", "askıda"); },
});

assert.deepEqual(await service.get("owner", "own"), { available: true, defaultMountPath: DEFAULT_MOUNT_PATH, mountPath: null, needsRedeploy: false });
assert.equal((await service.get("owner", "compose")).available, false);
await assert.rejects(service.get("stranger", "own"), { code: "DEPLOYMENT_NOT_FOUND" });

// Reddedilen istekler Coolify'a yazmaz.
await assert.rejects(service.set("owner", "own", { mountPath: "/etc" }), { code: "STORAGE_PATH_FORBIDDEN" });
await assert.rejects(service.set("owner", "own", { mountPath: "x" }), { code: "STORAGE_PATH_INVALID" });
await assert.rejects(service.set("owner", "own", { mountPath: "/data", extra: 1 }), { code: "STORAGE_FIELDS_INVALID" });
await assert.rejects(service.set("owner", "compose", { mountPath: "/data" }), { code: "STORAGE_UNSUPPORTED" });
await assert.rejects(service.set("owner", "db", { mountPath: "/data" }), { code: "STORAGE_UNSUPPORTED" });
await assert.rejects(service.set("owner", "adopted", { mountPath: "/data" }), { code: "STORAGE_UNSUPPORTED" });
await assert.rejects(service.set("owner", "suspended", { mountPath: "/data" }), { code: "SERVICE_SUSPENDED" });
await assert.rejects(service.set("stranger", "own", { mountPath: "/data" }), { code: "DEPLOYMENT_NOT_FOUND" });
flag = false;
await assert.rejects(service.set("owner", "own", { mountPath: "/data" }), { code: "STORAGE_UNAVAILABLE" });
flag = true;
assert.equal(calls.length, 0, "reddedilen istekler Coolify'a yazmamalı");

// Varsayılan yol, ekleme, aynı yolla tekrar (idempotent), yol değiştirme.
let result = await service.set("owner", "own", {});
assert.deepEqual(result, { available: true, defaultMountPath: "/app/data", mountPath: "/app/data", needsRedeploy: true });
assert.deepEqual(calls.at(-1), ["create", "app1", { name: "dv-data", mountPath: "/app/data" }]);
const count = calls.length;
result = await service.set("owner", "own", { mountPath: "/app/data/" });
assert.equal(calls.length, count, "aynı yol Coolify'a yeniden yazılmamalı");
assert.equal(result.needsRedeploy, false);
result = await service.set("owner", "own", { mountPath: "/data" });
assert.equal(result.mountPath, "/data");
assert.deepEqual(calls.slice(count).map(call => call[0]), ["delete", "create"]);
assert.equal(storages.filter(item => item.name.endsWith("dv-data")).length, 1, "aynı anda tek depolama");

// Müşteri dışı (Coolify'da başka adlı) depolamalara dokunulmaz.
storages.push({ uuid: "other", name: "app1-uploads", mount_path: "/uploads" });
await service.set("owner", "own", { mountPath: "/app/data" });
assert.ok(storages.some(item => item.uuid === "other"), "yönetilmeyen depolama silinmemeli");

// Kaldırma: onay şart.
await assert.rejects(service.remove("owner", "own", {}), { code: "STORAGE_CONFIRM_REQUIRED" });
await assert.rejects(service.remove("owner", "own", { confirm: "true" }), { code: "STORAGE_CONFIRM_REQUIRED" });
result = await service.remove("owner", "own", { confirm: true });
assert.deepEqual(result, { available: true, defaultMountPath: "/app/data", mountPath: null, needsRedeploy: true });
assert.deepEqual(storages.map(item => item.uuid), ["other"]);

console.log("deployment-storage smoke passed");
