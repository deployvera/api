import assert from "node:assert/strict";
import { makeClientIpMode, parseClientIpModeInput, transparentClientIpEnabled } from "./client-ip-mode.js";

class DeployError extends Error { constructor(code, message) { super(message); this.code = code; } }

// Giriş: yalnız mode alanı ve iki değer.
assert.deepEqual(parseClientIpModeInput({ mode: "TRANSPARENT" }), { mode: "TRANSPARENT" });
assert.deepEqual(parseClientIpModeInput({ mode: "HEADER" }), { mode: "HEADER" });
for (const bad of [null, [], {}, { mode: "transparent" }, { mode: "PROXY" }, { mode: 1 }])
  assert.equal(parseClientIpModeInput(bad).error, "CLIENT_IP_MODE_INVALID");
assert.equal(parseClientIpModeInput({ mode: "HEADER", deploymentId: "x" }).error, "CLIENT_IP_MODE_FIELDS_INVALID");

// Bayrak yalnız açıkça "true" iken açık.
assert.equal(transparentClientIpEnabled({}), false);
assert.equal(transparentClientIpEnabled({ CLIENT_IP_TRANSPARENT_ENABLED: "1" }), false);
assert.equal(transparentClientIpEnabled({ CLIENT_IP_TRANSPARENT_ENABLED: "TRUE" }), true);

const deployments = {
  own: { id: "own", coolify_resource_kind: "APPLICATION", exposure: "PUBLIC", service_status: "ACTIVE", client_ip_mode: "HEADER" },
  compose: { id: "compose", coolify_resource_kind: "APPLICATION", build_pack: "dockercompose", exposure: "PUBLIC", service_status: "ACTIVE" },
  db: { id: "db", coolify_resource_kind: "DATABASE", exposure: "PUBLIC", service_status: "ACTIVE" },
  private: { id: "private", coolify_resource_kind: "APPLICATION", exposure: "PRIVATE", service_status: "ACTIVE" },
  suspended: { id: "suspended", coolify_resource_kind: "APPLICATION", exposure: "PUBLIC", service_status: "SUSPENDED", client_ip_mode: "TRANSPARENT" },
};
const calls = [];
let sqlError = null;
let flag = true;
const tx = (strings, ...values) => { calls.push({ sql: strings.join("?"), values }); if (sqlError) throw sqlError; return [{ mode: values[1] }]; };
const applied = []; let applyError = null;
const service = makeClientIpMode({
  DeployError,
  enabled: () => flag,
  findDeployment: async (user, id) => (user === "owner" ? deployments[id] : null),
  assertOperable: deployment => { if (deployment.service_status !== "ACTIVE") throw new DeployError("SERVICE_SUSPENDED", "askıda"); },
  applyMode: async (deployment, mode) => { applied.push([deployment.id, mode]); if (applyError) throw applyError; },
  withUser: async (user, fn) => { assert.equal(user, "owner"); return fn(tx); },
});

assert.deepEqual(await service.get("owner", "own"), { mode: "HEADER", available: true });
assert.deepEqual(await service.get("owner", "private"), { mode: "HEADER", available: false });
await assert.rejects(service.get("stranger", "own"), { code: "DEPLOYMENT_NOT_FOUND" });
await assert.rejects(service.set("stranger", "own", { mode: "TRANSPARENT" }), { code: "DEPLOYMENT_NOT_FOUND" });
await assert.rejects(service.set("owner", "compose", { mode: "TRANSPARENT" }), { code: "CLIENT_IP_MODE_UNSUPPORTED" });
await assert.rejects(service.set("owner", "db", { mode: "TRANSPARENT" }), { code: "CLIENT_IP_MODE_UNSUPPORTED" });
await assert.rejects(service.set("owner", "private", { mode: "TRANSPARENT" }), { code: "CLIENT_IP_MODE_PRIVATE" });
await assert.rejects(service.set("owner", "suspended", { mode: "TRANSPARENT" }), { code: "SERVICE_SUSPENDED" });
assert.equal(calls.length, 0, "reddedilen istekler veritabanına yazmamalı");

assert.deepEqual(await service.set("owner", "own", { mode: "TRANSPARENT" }), { mode: "TRANSPARENT", available: true });
assert.match(calls.at(-1).sql, /deployment_client_ip_mode_set/);
assert.deepEqual(calls.at(-1).values, ["own", "TRANSPARENT"]);
assert.deepEqual(applied, [["own", "TRANSPARENT"]], "yalnız kabul edilen istek çalışma zamanına gider");
applyError = new Error("engine down");
await assert.rejects(service.set("owner", "own", { mode: "HEADER" }), { message: "engine down" });
applyError = null;

// Askıdaki hizmet HEADER'a dönebilir (geri dönüş her zaman serbest).
assert.equal((await service.set("owner", "suspended", { mode: "HEADER" })).mode, "HEADER");

// Bayrak kapalı: TRANSPARENT reddedilir, HEADER'a dönüş çalışır.
flag = false;
const before = calls.length;
await assert.rejects(service.set("owner", "own", { mode: "TRANSPARENT" }), { code: "CLIENT_IP_MODE_UNAVAILABLE" });
assert.equal(calls.length, before);
assert.equal((await service.set("owner", "own", { mode: "HEADER" })).mode, "HEADER");
assert.equal((await service.get("owner", "own")).available, false);
flag = true;

sqlError = new Error("CLIENT_IP_MODE_PRIVATE");
await assert.rejects(service.set("owner", "own", { mode: "TRANSPARENT" }), { code: "CLIENT_IP_MODE_PRIVATE" });
sqlError = new Error("connection reset");
await assert.rejects(service.set("owner", "own", { mode: "TRANSPARENT" }), { message: "connection reset" });

console.log("PASS: client IP mode input, feature flag, owner/kind/exposure/operability guards, SQL error mapping, HEADER rollback while suspended");
