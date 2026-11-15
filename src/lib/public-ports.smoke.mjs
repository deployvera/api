import assert from "node:assert/strict";
import { makePublicPorts, parsePublicPortInput, publicPortView } from "./public-ports.js";

class DeployError extends Error { constructor(code, message) { super(message); this.code = code; } }

// Giriş doğrulaması: yalnız targetPort/protocol, aralık ve protokol listesi.
assert.deepEqual(parsePublicPortInput({ targetPort: 25565 }), { targetPort: 25565, protocol: "TCP" });
assert.deepEqual(parsePublicPortInput({ targetPort: "19132", protocol: "UDP" }), { targetPort: 19132, protocol: "UDP" });
assert.deepEqual(parsePublicPortInput({ targetPort: 8080, protocol: "TCP_UDP" }), { targetPort: 8080, protocol: "TCP_UDP" });
for (const bad of [null, [], {}, { targetPort: 0 }, { targetPort: 65536 }, { targetPort: 1.5 }, { targetPort: "80abc" }, { targetPort: "" }])
  assert.equal(parsePublicPortInput(bad).error, "PUBLIC_PORT_TARGET_INVALID");
for (const protocol of ["tcp", "SCTP", "", null]) assert.equal(parsePublicPortInput({ targetPort: 80, protocol }).error, "PUBLIC_PORT_PROTOCOL_INVALID");
assert.equal(parsePublicPortInput({ targetPort: 80, publicPort: 21000 }).error, "PUBLIC_PORT_FIELDS_INVALID");
assert.equal(parsePublicPortInput({ targetPort: 80, hostIp: "0.0.0.0" }).error, "PUBLIC_PORT_FIELDS_INVALID");

// Görünüm: geçersiz host yapılandırması adres üretmez.
const row = { public_port: 21003, target_port: 25565, protocol: "TCP" };
assert.deepEqual(publicPortView(row, "Play.DeployVera.com"), { publicPort: 21003, targetPort: 25565, protocol: "TCP", host: "play.deployvera.com", address: "play.deployvera.com:21003" });
assert.equal(publicPortView(row, "bad host/x").address, null);
assert.equal(publicPortView(null), null);

// Servis: sahiplik, kaynak türü, operasyon kilidi ve SQL hata eşlemesi.
const calls = [];
const deployments = {
  own: { id: "own", coolify_resource_kind: "APPLICATION", service_status: "ACTIVE" },
  db: { id: "db", coolify_resource_kind: "DATABASE", service_status: "ACTIVE" },
  suspended: { id: "suspended", coolify_resource_kind: "APPLICATION", service_status: "SUSPENDED" },
  private: { id: "private", coolify_resource_kind: "APPLICATION", service_status: "ACTIVE", exposure: "PRIVATE" },
  compose: { id: "compose", coolify_resource_kind: "APPLICATION", service_status: "ACTIVE", build_pack: "dockercompose" },
};
let sqlResult = [row];
let sqlError = null;
const tx = (strings, ...values) => { calls.push({ sql: strings.join("?"), values }); if (sqlError) throw sqlError; return sqlResult; };
let portsEnabled = true;
const service = makePublicPorts({
  DeployError,
  enabled: () => portsEnabled,
  findDeployment: async (user, id) => (user === "owner" ? deployments[id] : null),
  assertOperable: deployment => { if (deployment.service_status !== "ACTIVE") throw new DeployError("SERVICE_SUSPENDED", "askıda"); },
  withUser: async (user, fn) => { assert.equal(user, "owner"); return fn(tx); },
});

await assert.rejects(service.assign("stranger", "own", { targetPort: 25565 }), { code: "DEPLOYMENT_NOT_FOUND" });
await assert.rejects(service.get("stranger", "own"), { code: "DEPLOYMENT_NOT_FOUND" });
await assert.rejects(service.assign("owner", "db", { targetPort: 5432 }), { code: "PUBLIC_PORT_UNSUPPORTED" });
await assert.rejects(service.assign("owner", "suspended", { targetPort: 25565 }), { code: "SERVICE_SUSPENDED" });
await assert.rejects(service.assign("owner", "private", { targetPort: 25565 }), { code: "PUBLIC_PORT_PRIVATE" });
await assert.rejects(service.assign("owner", "compose", { targetPort: 25565 }), { code: "PUBLIC_PORT_UNSUPPORTED" });
await assert.rejects(service.assign("owner", "own", { targetPort: 25565, protocol: "ICMP" }), { code: "PUBLIC_PORT_PROTOCOL_INVALID" });
assert.equal(calls.length, 0, "reddedilen istekler veritabanına yazmamalı");

const assigned = await service.assign("owner", "own", { targetPort: 25565 });
assert.equal(assigned.publicPort, 21003);
assert.match(calls.at(-1).sql, /public_port_assign/);
assert.deepEqual(calls.at(-1).values, ["own", 25565, "TCP"]);

sqlError = new Error("PUBLIC_PORT_QUOTA");
await assert.rejects(service.assign("owner", "own", { targetPort: 25565 }), { code: "PUBLIC_PORT_QUOTA" });
sqlError = new Error("PUBLIC_PORT_POOL_EXHAUSTED");
await assert.rejects(service.assign("owner", "own", { targetPort: 25565 }), { code: "PUBLIC_PORT_POOL_EXHAUSTED" });
sqlError = new Error("connection reset");
await assert.rejects(service.assign("owner", "own", { targetPort: 25565 }), { message: "connection reset" });
sqlError = null;

// Bayrak kapalıyken yeni yuva alınamaz; bırakma yine serbest.
portsEnabled = false;
const callsBeforeFlag = calls.length;
await assert.rejects(service.assign("owner", "own", { targetPort: 25565 }), { code: "PUBLIC_PORT_UNAVAILABLE" });
assert.equal(calls.length, callsBeforeFlag, "disabled flag must not reach the database");
assert.equal(service.available(), false);

// Askıdaki hizmet yuvasını bırakabilir (yalnız sahiplik denetlenir).
sqlResult = [{ released: true }];
assert.equal(await service.release("owner", "suspended"), true);
assert.match(calls.at(-1).sql, /public_port_release/);

console.log("PASS: public port feature flag (off blocks assign, release allowed), input validation, owner/kind/operability guards, SQL error mapping, release while suspended");
