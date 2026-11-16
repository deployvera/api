import assert from "node:assert/strict";
import { stripInternalDeploymentFields, ownDeploymentsOnly, INTERNAL_DEPLOYMENT_FIELDS } from "./customer-deployment-view.js";
const row = (user_id, id) => ({ id, user_id, name: "x", coolify_app_uuid: "u", coolify_private_key_uuid: "k", source_webhook_secret_hash: "h", source_webhook_id: "1", source_deploy_key_id: "2", coolify_resource_kind: "APPLICATION" });
const rows = [row("me", "a"), row("owner", "b")];
// Jeton: paylaşılan (başkasının) satırlar elenir.
assert.deepEqual(ownDeploymentsOnly(rows, "me").map((d) => d.id), ["a"]);
// Tüm iç alanlar çıkar, panelin kullandığı alanlar kalır.
const stripped = stripInternalDeploymentFields(rows);
for (const r of stripped) { for (const k of INTERNAL_DEPLOYMENT_FIELDS) assert.equal(k in r, false); assert.equal(r.coolify_resource_kind, "APPLICATION"); assert.equal(r.name, "x"); }
assert.equal(rows[0].coolify_app_uuid, "u", "girdi değiştirilmez");
assert.equal("source_webhook_secret_hash" in stripInternalDeploymentFields(rows[0]), false);
console.log("PASS: jeton listesi yalnız kendi dağıtımlarını gösterir; webhook gizli özeti ve Coolify iç alanları çıkarılır");
