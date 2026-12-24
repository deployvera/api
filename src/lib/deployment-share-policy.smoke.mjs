// Proje paylaşımı: rol politikası (varsayılan ret) ve ara katmanda zorunlu kılınması.
import assert from "node:assert/strict";
import { deploymentSubpath, shareCapabilities, shareRoleAllows } from "./deployment-share-policy.js";
import { makeSharedServiceMiddleware, resourceUserId } from "./shared-service-context.js";

const id = "11111111-1111-4111-8111-111111111111";
assert.equal(deploymentSubpath(`/deployments/${id}`), "");
assert.equal(deploymentSubpath(`/deployments/${id}/`), "");
assert.equal(deploymentSubpath(`//deployments//${id}//logs/`), "/logs");
assert.equal(deploymentSubpath(`/services/${id}`), null);

const allow = (role, method, sub) => shareRoleAllows(role, method, sub);
// Görüntüleyen: okur, değiştiremez; gizli değerleri göremez.
for (const sub of ["", "/logs", "/builds", "/builds/abc", "/traffic", "/access", "/commit-status"]) assert.ok(allow("VIEWER", "GET", sub), sub);
for (const [m, sub] of [["GET", "/envs"], ["GET", "/preview-auth"], ["POST", "/deploy"], ["POST", "/restart"], ["PATCH", ""], ["POST", "/workspace"], ["DELETE", ""]]) assert.ok(!allow("VIEWER", m, sub), `${m} ${sub}`);
// Geliştirici: yayınlar ve yeniden başlatır; ortam değişkeni ve alan adı yok.
for (const [m, sub] of [["POST", "/deploy"], ["POST", "/restart"], ["POST", "/stop"], ["POST", "/builds/x/rollback"], ["POST", "/repository-commits/abc/deploy"]]) assert.ok(allow("DEVELOPER", m, sub), `${m} ${sub}`);
for (const [m, sub] of [["GET", "/envs"], ["POST", "/envs"], ["PATCH", "/domain"], ["POST", "/workspace"], ["PATCH", ""]]) assert.ok(!allow("DEVELOPER", m, sub), `${m} ${sub}`);
// Yönetici: silme, hizmet taşıma ve paylaşım yönetimi hariç her şey.
for (const [m, sub] of [["GET", "/envs"], ["POST", "/envs/bulk"], ["DELETE", "/envs/u1"], ["PATCH", "/domain"], ["POST", "/workspace"], ["PATCH", ""], ["POST", "/deploy"]]) assert.ok(allow("MANAGER", m, sub), `${m} ${sub}`);
for (const [m, sub] of [["DELETE", ""], ["PATCH", "/service"], ["GET", "/shares"], ["PUT", "/shares"], ["DELETE", "/shares/abc"], ["GET", "/envs/../shares"], ["POST", "/unknown"]]) assert.ok(!allow("MANAGER", m, sub), `${m} ${sub}`);
// Herkes kendi erişimini bırakabilir; bilinmeyen rol hiçbir şeye erişemez.
for (const role of ["VIEWER", "DEVELOPER", "MANAGER"]) assert.ok(allow(role, "DELETE", "/shares/me"));
assert.ok(!allow("OWNER", "GET", ""));
assert.ok(!allow("ADMIN", "GET", ""));
assert.ok(!allow(undefined, "GET", ""));
assert.ok(!allow("VIEWER", "GET", null));
assert.deepEqual(shareCapabilities("DEVELOPER"), { role: "DEVELOPER", view: true, deploy: true, manage: false, share: false, delete: false });
assert.equal(shareCapabilities("OWNER").share, true);

// Ara katman: proje paylaşımında rol denetimi uygulanır, sahiplik bağlamı korunur.
const run = async (resolved, method, path, extra = {}) => {
  const { reply, ...rest } = extra;
  const req = { method, path, user: { id: "actor" }, headers: {}, ...rest };
  let status = 200, body = null, nexted = false;
  const res = { status(v) { status = v; return { json: (b) => { body = b; } }; }, json: (b) => { body = b; } };
  await makeSharedServiceMiddleware({ authenticate: (r, s, n) => n(), resolve: async () => resolved })(req, res, () => { nexted = true; if (reply) res.json(reply); });
  return { req, status, body, nexted };
};
let r = await run({ owner: "owner", role: "VIEWER" }, "GET", `/deployments/${id}/logs`);
assert.ok(r.nexted); assert.equal(resourceUserId(r.req), "owner"); assert.equal(r.req.user.id, "actor"); assert.equal(r.req.deploymentShareRole, "VIEWER");
r = await run({ owner: "owner", role: "VIEWER" }, "POST", `/deployments/${id}/deploy`);
assert.ok(!r.nexted); assert.equal(r.status, 403); assert.equal(r.body.code, "SHARE_ROLE_FORBIDDEN");
r = await run({ owner: "owner", role: "MANAGER" }, "DELETE", `/deployments/${id}`);
assert.equal(r.status, 403);
r = await run({ owner: "owner", role: "MANAGER" }, "GET", `/services/${id}`);
assert.ok(!r.nexted); assert.equal(r.status, 404);
// Ortak hiçbir uçta (yayın, yeniden başlatma…) iç alanları görmez; sahibin yanıtı aynı kalır.
const reply = { status: "ok", deployment: { id, name: "x", source_webhook_secret_hash: "h", source_deploy_key_id: "1", coolify_private_key_uuid: "k" } };
r = await run({ owner: "owner", role: "DEVELOPER" }, "POST", `/deployments/${id}/deploy`, { reply });
assert.deepEqual(r.body, { status: "ok", deployment: { id, name: "x" } });
r = await run("owner", "POST", `/deployments/${id}/deploy`, { reply });
assert.deepEqual(r.body, reply);
// Sahip / hizmet ortağı (rol yok) değişmeden geçer.
r = await run("owner", "DELETE", `/deployments/${id}`);
assert.ok(r.nexted); assert.equal(r.req.deploymentShareRole, undefined);
// Erişim jetonu paylaşılan projeye hiç ulaşamaz.
r = await run({ owner: "owner", role: "MANAGER" }, "GET", `/deployments/${id}`, { pat: { kind: "pat" } });
assert.ok(!r.nexted); assert.equal(r.status, 404);

console.log("PASS deployment share roles: viewer reads, developer deploys, manager configures; delete/move/share stay with owner; tokens and other resources denied");
