import assert from "node:assert/strict";
import crypto from "node:crypto";
import postgres from "postgres";

// Denetim suspension/collaborator-projects-not-stopped: askıya alma/ban, paylaşımlı hizmetteki collaborator
// projelerini bulabilmeli (RLS'ten bağımsız) ve yalnız ilgili hesaba bağlı, çalışan dağıtımları döndürmeli.
if (process.env.NODE_ENV !== "test" || process.env.DB_HOST !== "127.0.0.1") throw new Error("Local test database required");
const sql = (await import("../config/db.js")).default;
const redis = (await import("../config/redis.js")).default;
const owner = postgres({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), database: process.env.DB_NAME,
  user: process.env.DB_OWNER, password: process.env.DB_OWNER_PASSWORD });
const ids = [];
const mkUser = async (tag) => {
  const [u] = await owner`INSERT INTO users (email, password, role, status, email_verified)
    VALUES (${`${tag}-${crypto.randomUUID()}@example.test`}, 'x', 'user', 'ACTIVE', true) RETURNING id`;
  ids.push(u.id);
  return u.id;
};
const listed = async (accountId) => (await sql`SELECT id FROM admin_list_account_deployments(${accountId}::uuid)`).map((r) => r.id).sort();
try {
  const [plan] = await owner`SELECT id FROM plans LIMIT 1`;
  const A = await mkUser("owner");
  const B = await mkUser("collab");
  const C = await mkUser("bystander");
  const [shared] = await owner`INSERT INTO services(user_id,plan_id,unit_price,status) VALUES (${A},${plan.id},0,'ACTIVE') RETURNING id`;
  const [cSvc] = await owner`INSERT INTO services(user_id,plan_id,unit_price,status) VALUES (${C},${plan.id},0,'ACTIVE') RETURNING id`;
  await owner`INSERT INTO service_collaborators(service_id,user_id,granted_by) VALUES (${shared.id},${B},${A})`;
  const dep = async (userId, serviceId, name, status = "LIVE") =>
    (await owner`INSERT INTO deployments(user_id,service_id,name,status) VALUES (${userId},${serviceId},${name},${status}) RETURNING id`)[0].id;
  const [bSvc] = await owner`INSERT INTO services(user_id,plan_id,unit_price,status) VALUES (${B},${plan.id},0,'ACTIVE') RETURNING id`;
  // Collaborator projesi önce kendi hizmetinde doğar, sonra paylaşılan hizmete taşınır (migration 117 yolu).
  const move = async (id) => { await owner`UPDATE deployments SET service_id=${shared.id} WHERE id=${id}`; return id; };
  const dA = await dep(A, shared.id, "owner project");
  const dB = await move(await dep(B, bSvc.id, "collaborator project"));
  const dBStopped = await move(await dep(B, bSvc.id, "collaborator stopped", "STOPPED"));
  const dC = await dep(C, cSvc.id, "bystander project");

  // Sahip askıya alınır: kendi + collaborator projesi; başka hesap yok; durmuş olan yok.
  await owner`UPDATE users SET status='SUSPENDED' WHERE id=${A}`;
  assert.deepEqual(await listed(A), [dA, dB].sort(), "sahibin hizmetindeki collaborator projesi de bulunmalı");
  // Collaborator ban edilir: sahibi olmadığı hizmetteki projesi bulunmalı; sahibin projesi dahil olmamalı.
  await owner`UPDATE users SET status='BANNED' WHERE id=${B}`;
  assert.deepEqual(await listed(B), [dB], "collaborator'ın paylaşımlı hizmetteki projesi bulunmalı");
  assert.deepEqual(await listed(C), [dC], "yalnız ilgili hesap");
  // Idempotent: durdurulmuş dağıtım artık dönmez.
  await owner`UPDATE deployments SET status='STOPPED' WHERE id=${dB}`;
  assert.deepEqual(await listed(B), []);
  assert.ok(!(await listed(A)).includes(dBStopped));
  // Kullanıcı bağlamıyla çağrılamaz.
  await assert.rejects(sql.begin(async (tx) => {
    await tx`SELECT set_config('app.user_id', ${A}, true)`;
    await tx`SELECT * FROM admin_list_account_deployments(${B}::uuid)`;
  }), /ADMIN_SERVER_ONLY/);
  console.log("account-deployments integration: OK");
} finally {
  if (ids.length) await owner`DELETE FROM deployments WHERE user_id = ANY(${ids})`;
  if (ids.length) await owner`DELETE FROM service_collaborators WHERE granted_by = ANY(${ids}) OR user_id = ANY(${ids})`;
  if (ids.length) await owner`DELETE FROM users WHERE id = ANY(${ids})`;
  await owner.end(); await sql.end(); redis.disconnect?.();
}
