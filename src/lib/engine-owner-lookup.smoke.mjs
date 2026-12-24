// Motor sahip sorgusu: doğrulama, kapalı uç, Traefik başlığı, belirteç, sonuç biçimi/kırpma. Veritabanısız.
import assert from "node:assert/strict";
import { createEngineOwnerMiddlewares, parseUuids, shapeOwners, customerCode, tokenMatches } from "./engine-owner-lookup.js";

const ok = (name) => console.log(`✓ ${name}`);
const TOKEN = "t".repeat(40);
const A = "a".repeat(24);
const B = "b1".repeat(12);
const USER = "0f3a9c21-1111-2222-3333-444444444444";

/** Ara katmanları sırayla çalıştırır; sonuç { status, body }. */
async function call({ token = TOKEN, headers = {}, body = { uuids: [A] }, rows = [], fail = false } = {}) {
  const queries = [];
  const chain = createEngineOwnerMiddlewares({
    query: async (u) => { queries.push(u); if (fail) throw new Error("db"); return rows; },
    getToken: () => token, log: {},
  });
  const res = { code: 200, status(c) { this.code = c; return this; }, json(b) { this.body = b; this.done = true; return this; } };
  const req = { headers, body };
  for (const fn of chain) {
    let advanced = false;
    await fn(req, res, () => { advanced = true; });
    if (!advanced) break;
  }
  return { status: res.code, body: res.body, queries };
}
const auth = { authorization: `Bearer ${TOKEN}` };

assert.equal((await call({ token: "", headers: auth })).status, 404); ok("belirteç yok -> 404");
assert.equal((await call({ token: "kisa", headers: { authorization: "Bearer kisa" } })).status, 404); ok("belirteç <32 -> 404");
for (const h of ["x-forwarded-for", "x-forwarded-host", "x-real-ip"]) {
  assert.equal((await call({ headers: { ...auth, [h]: "1.2.3.4" } })).status, 404);
}
ok("Traefik başlıkları -> 404");
assert.equal((await call({ headers: { authorization: `Bearer ${"x".repeat(40)}` } })).status, 404); ok("yanlış belirteç -> 404");
assert.equal((await call({ headers: {} })).status, 404); ok("başlıksız -> 404");
assert.equal((await call({ headers: { authorization: `Bearer ${TOKEN}x` } })).status, 404); ok("farklı uzunlukta belirteç -> 404");
assert.equal(tokenMatches("a", "a"), true); assert.equal(tokenMatches("a", "b"), false);

for (const body of [{}, { uuids: [] }, { uuids: "x" }, { uuids: ["ABC"] }, { uuids: ["a".repeat(19)] }, { uuids: ["a".repeat(33)] },
  { uuids: [A, 5] }, { uuids: Array.from({ length: 501 }, (_, i) => `a${String(i).padStart(20, "0")}`) }]) {
  const r = await call({ headers: auth, body });
  assert.equal(r.status, 400); assert.equal(r.queries.length, 0);
}
ok("geçersiz gövde -> 400, sorgu yok");
assert.equal(parseUuids({ uuids: Array.from({ length: 500 }, (_, i) => `a${String(i).padStart(20, "0")}`) }).length, 500); ok("500 öğe geçerli");
assert.deepEqual(parseUuids({ uuids: [A, A] }), [A]); ok("yinelenenler tekilleşir");

const rows = [
  { resource_uuid: A, kind: "service", user_id: USER, user_email: "a@b.co", service_label: "S".repeat(100), plan_id: "pro", plan_name: { tr: "Profesyonel", en: "Pro" }, project: "P".repeat(200) },
  { resource_uuid: A, kind: "database", user_id: "ffffffff-0", user_email: "x", plan_id: "z", plan_name: null, project: "x" },
  { resource_uuid: B, kind: "database", user_id: USER, user_email: "e".repeat(300), service_label: null, plan_id: "basic", plan_name: null, project: null },
];
const r = await call({ headers: auth, body: { uuids: [A, B, "c".repeat(24)] }, rows });
assert.equal(r.status, 200);
assert.deepEqual(Object.keys(r.body.owners).sort(), [A, B].sort());
const a = r.body.owners[A];
assert.equal(a.kind, "service"); assert.equal(a.customer, "0F3A9C21"); assert.equal(a.plan, "Profesyonel");
assert.equal(a.service_label.length, 60); assert.equal(a.project.length, 80);
const b = r.body.owners[B];
assert.equal(b.kind, "database"); assert.equal(b.email.length, 254); assert.equal(b.plan, "basic");
assert.ok(!("service_label" in b) && !("project" in b));
ok("sonuç biçimi, ilk satır kazanır, bilinmeyen uuid yok, kırpma, plan tr/yedek");
assert.equal(customerCode(USER), "0F3A9C21");
assert.equal(shapeOwners([{ resource_uuid: A, kind: "weird", user_id: USER, plan_name: "Düz" }])[A].kind, "application"); ok("bilinmeyen tür -> application");
assert.equal((await call({ headers: auth, fail: true })).status, 500); ok("sorgu hatası -> 500");

const APP = "c".repeat(24);
const linked = shapeOwners([
  { resource_uuid: B, kind: "database", user_id: USER, plan_id: "p", linked_app_uuid: null, link_via: null },
  { resource_uuid: B, kind: "database", user_id: USER, plan_id: "p", linked_app_uuid: APP, link_via: "managed" },
  { resource_uuid: B, kind: "database", user_id: USER, plan_id: "p", linked_app_uuid: APP, link_via: "managed" },
  { resource_uuid: B, kind: "database", user_id: USER, plan_id: "p", linked_app_uuid: APP, link_via: "connection" },
  { resource_uuid: B, kind: "database", user_id: USER, plan_id: "p", linked_app_uuid: "BAD!", link_via: "connection" },
]);
assert.deepEqual(linked[B].links, [{ app_uuid: APP, via: "managed" }, { app_uuid: APP, via: "connection" }]);
assert.ok(!("links" in a) && !("links" in b)); ok("links: birleşir, tekilleşir, boş/geçersiz atlanır, alan yoksa links yok");
