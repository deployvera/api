import assert from "node:assert/strict";

process.env.COOLIFY_SERVER_UUID = "srv-1";
delete process.env.COOLIFY_PLACEMENT_SERVER_UUIDS;
const coolify = await import("./coolify.js");

// Tek sunucu: bugünkü davranış aynen korunur.
assert.equal(coolify.pickServer(), "srv-1");
assert.equal(coolify.serviceServerUuid({}), "srv-1", "yerleşim kaydı olmayan eski hizmet varsayılanda");
assert.equal(coolify.serviceServerUuid({ coolify_server_uuid: "srv-2" }), "srv-2");

// Ölçüm yoksa listenin ilki (operatör sırayla yönlendirir).
assert.equal(coolify.pickServer({ servers: ["srv-2", "srv-1"] }), "srv-2");
// En çok boş RAM; eşitlikte az uygulama; ölçümsüz aday seçilmez.
const usage = { "srv-1": { freeMemoryMb: 2000, apps: 120 }, "srv-2": { freeMemoryMb: 9000, apps: 10 } };
assert.equal(coolify.pickServer({ servers: ["srv-1", "srv-2"], usage }), "srv-2");
assert.equal(coolify.pickServer({ servers: ["srv-1", "srv-2"], usage: { ...usage, "srv-2": { freeMemoryMb: 2000, apps: 5 } } }), "srv-2");
assert.equal(coolify.pickServer({ servers: ["srv-1", "srv-3"], usage: { "srv-1": { freeMemoryMb: 10 } } }), "srv-1");

// Oluşturma gövdeleri seçilen sunucuyu taşır; verilmezse varsayılan.
assert.equal(coolify.buildManagedDatabasePayload({ projectUuid: "p", name: "n", engine: "REDIS", password: "x" }).server_uuid, "srv-1");
assert.equal(coolify.buildManagedDatabasePayload({ projectUuid: "p", name: "n", engine: "REDIS", password: "x", serverUuid: "srv-2" }).server_uuid, "srv-2");
console.log("✓ server placement: tek sunucuda varsayılan, çoklu sunucuda boş RAM'e göre seçim");

const { planServiceMove } = await import("./server-move-plan.js");
const service = { id: "11111111-1111-4111-8111-111111111111" };
assert.deepEqual(planServiceMove({ service, sourceServerUuid: "srv-1", targetServerUuid: "srv-1" }).steps, []);
const plan = planServiceMove({
  service, sourceServerUuid: "srv-1", targetServerUuid: "srv-2",
  databases: [{ id: "db1", engine: "POSTGRESQL", coolify_uuid: "c1" }],
  deployments: [
    { id: "d1", name: "site", coolify_app_uuid: "a1", custom_domain: "ornek.com", exposure: "PUBLIC" },
    { id: "d2", name: "api", coolify_app_uuid: "a2", custom_domain: "api.ornek.com", exposure: "PUBLIC" },
    { id: "d3", name: "w", coolify_app_uuid: "a3", build_pack: "dockercompose", exposure: "PRIVATE" },
  ],
});
assert.equal(plan.blockers.length, 1, "Compose elle taşınır");
assert.ok(plan.steps.some((s) => s.includes("ornek.com kök alan")), "kök alan aktarma rotası ister");
assert.ok(!plan.steps.some((s) => s.includes("api.ornek.com kök")), "alt alan CNAME kendiliğinden izler");
assert.ok(plan.steps.some((s) => s.includes("dv-<yeni uuid>")), "DB takma adı değişir");
assert.equal(plan.steps.at(-2), "services.coolify_server_uuid = srv-2");
console.log("✓ server move plan: hizmet birimi, kök alan aktarma, Compose engeli");
