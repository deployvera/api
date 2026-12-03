import assert from "node:assert/strict";
import crypto from "node:crypto";
import postgres from "postgres";

// Proje paylaşımı (migration 208): yalnız sahip paylaşır; paylaşılan kişi rolünü ve sahibini
// SQL'den alır, başka projeye/hizmete ulaşamaz; yazma denetim kaydına gerçek aktörle düşer.
if (process.env.NODE_ENV !== "test" || process.env.DB_HOST !== "127.0.0.1") throw new Error("Local test database required");
const owner = postgres({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), database: process.env.DB_NAME,
  user: process.env.DB_OWNER, password: process.env.DB_OWNER_PASSWORD });
const app = postgres({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), database: process.env.DB_NAME,
  user: process.env.DB_USER, password: process.env.DB_PASSWORD });
const ids = [];
const mkUser = async (tag, status = "ACTIVE") => {
  const email = `${tag}-${crypto.randomUUID()}@example.test`;
  const [u] = await owner`INSERT INTO users (email, password, role, status, email_verified) VALUES (${email}, 'x', 'user', ${status}, true) RETURNING id`;
  ids.push(u.id);
  return { id: u.id, email };
};
// hosting_app olarak, verilen kullanıcı bağlamında çalıştırır (withUser ile aynı).
const as = (user, fn) => app.begin(async (tx) => { await tx`SELECT set_config('app.user_id', ${user.id}, true)`; return fn(tx); });
try {
  const [plan] = await owner`SELECT id FROM plans LIMIT 1`;
  const A = await mkUser("owner"), B = await mkUser("viewer"), C = await mkUser("dev"), D = await mkUser("outsider"), X = await mkUser("inactive", "SUSPENDED");
  const [svc] = await owner`INSERT INTO services(user_id,plan_id,unit_price,status) VALUES (${A.id},${plan.id},0,'ACTIVE') RETURNING id`;
  const [dep] = await owner`INSERT INTO deployments(user_id,service_id,name,status,domain) VALUES (${A.id},${svc.id},'paylasilan','LIVE',${`p-${crypto.randomUUID()}.example.test`}) RETURNING id`;
  const [other] = await owner`INSERT INTO deployments(user_id,service_id,name,status,domain) VALUES (${A.id},${svc.id},'ozel','LIVE',${`o-${crypto.randomUUID()}.example.test`}) RETURNING id`;
  const grant = (actor, email, role, target = dep.id) => as(actor, (tx) => tx`SELECT deployment_share_grant(${target}::uuid, ${email}, ${role}) AS r`).then((r) => r[0].r);

  // Yalnız sahip paylaşır; doğrulamalar.
  assert.equal(await grant(D, B.email, "VIEWER"), "NOT_OWNER");
  assert.equal(await grant(A, "yok@example.test", "VIEWER"), "USER_NOT_FOUND");
  assert.equal(await grant(A, X.email, "VIEWER"), "USER_NOT_FOUND", "inactive account cannot be invited");
  assert.equal(await grant(A, A.email, "VIEWER"), "SELF");
  assert.equal(await grant(A, B.email, "OWNER"), "INVALID_ROLE");
  assert.equal(await grant(A, ` ${B.email.toUpperCase()} `, "VIEWER"), "OK", "email match is trimmed and case-insensitive");
  assert.equal(await grant(A, C.email, "VIEWER"), "OK");
  assert.equal(await grant(A, C.email, "DEVELOPER"), "OK", "re-grant updates the role");
  // hosting_app tabloya doğrudan yazamaz.
  await assert.rejects(as(B, (tx) => tx`INSERT INTO deployment_collaborators(deployment_id,user_id,role,granted_by) VALUES (${other.id},${B.id},'MANAGER',${B.id})`));

  // Rol ve sahip çözümü.
  const access = (actor, target, method = "GET") => as(actor, (tx) => tx`SELECT owner, role FROM deployment_share_access(${target}::uuid, ${method})`);
  assert.deepEqual([...await access(B, dep.id)].map((r) => [r.owner, r.role]), [[A.id, "VIEWER"]]);
  assert.deepEqual([...await access(C, dep.id)].map((r) => r.role), ["DEVELOPER"]);
  assert.equal((await access(B, other.id)).length, 0, "other project of the same owner stays private");
  assert.equal((await access(D, dep.id)).length, 0);
  assert.equal((await access(A, dep.id)).length, 0, "owner is resolved by shared_resource_owner, not as a share");
  // Proje paylaşımı hizmet ortaklığı vermez.
  assert.equal((await as(B, (tx) => tx`SELECT shared_resource_owner('deployments', ${dep.id}::uuid, 'GET') AS o`))[0].o, null);
  assert.equal((await as(B, (tx) => tx`SELECT shared_resource_owner('services', ${svc.id}::uuid, 'GET') AS o`))[0].o, null);
  assert.equal((await as(B, (tx) => tx`SELECT id FROM services WHERE id=${svc.id}`)).length, 0);
  // Yazma isteği denetim kaydına gerçek aktörle düşer; okuma düşmez.
  const before = (await owner`SELECT count(*)::int AS n FROM service_collaboration_audit WHERE resource_id=${dep.id}`)[0].n;
  await access(C, dep.id, "POST");
  await access(C, dep.id, "GET");
  const audit = await owner`SELECT actor_user_id, owner_user_id, resource_type, method FROM service_collaboration_audit WHERE resource_id=${dep.id} ORDER BY id`;
  assert.equal(audit.length, before + 1);
  assert.deepEqual({ ...audit.at(-1) }, { actor_user_id: C.id, owner_user_id: A.id, resource_type: "deployments", method: "POST" });

  // Listeler: paylaşılan kişi kendi listesini, sahip proje listesini görür; başkası boş görür.
  const mine = await as(B, (tx) => tx`SELECT id, role, owner_email FROM deployment_shares_for_me()`);
  assert.deepEqual(mine.map((r) => [r.id, r.role, r.owner_email]), [[dep.id, "VIEWER", A.email]]);
  assert.equal((await as(A, (tx) => tx`SELECT * FROM deployment_share_list(${dep.id}::uuid)`)).length, 2);
  assert.equal((await as(C, (tx) => tx`SELECT * FROM deployment_share_list(${dep.id}::uuid)`)).length, 0, "collaborators cannot list other collaborators");
  assert.equal((await as(B, (tx) => tx`SELECT * FROM deployment_collaborators`)).length, 1, "RLS: only own share rows");

  // Askıya alınan paylaşılan kişi erişimini kaybeder.
  await owner`UPDATE users SET status='SUSPENDED' WHERE id=${C.id}`;
  assert.equal((await access(C, dep.id)).length, 0);
  await owner`UPDATE users SET status='ACTIVE' WHERE id=${C.id}`;

  // Kaldırma: başkası kaldıramaz; kişi kendini bırakabilir; sahip herkesi kaldırır.
  const revoke = (actor, member) => as(actor, (tx) => tx`SELECT deployment_share_revoke(${dep.id}::uuid, ${member}::uuid) AS r`).then((r) => r[0].r);
  assert.equal(await revoke(C, B.id), false);
  assert.equal(await revoke(D, B.id), false);
  assert.equal(await revoke(B, B.id), true);
  assert.equal(await revoke(A, C.id), true);
  assert.equal((await access(C, dep.id)).length, 0);

  // Proje silinince paylaşımlar da silinir.
  assert.equal(await grant(A, B.email, "MANAGER"), "OK");
  await owner`DELETE FROM deployments WHERE id=${dep.id}`;
  assert.equal((await owner`SELECT count(*)::int AS n FROM deployment_collaborators WHERE deployment_id=${dep.id}`)[0].n, 0);
  console.log("PASS deployment sharing: owner-only grant, per-project role resolution, no service access, audit, revoke and cascade");
} finally {
  if (ids.length) {
    await owner`DELETE FROM service_collaboration_audit WHERE actor_user_id = ANY(${ids}) OR owner_user_id = ANY(${ids})`;
    await owner`DELETE FROM deployments WHERE user_id = ANY(${ids})`;
    await owner`DELETE FROM services WHERE user_id = ANY(${ids})`;
    await owner`DELETE FROM users WHERE id = ANY(${ids})`;
  }
  await owner.end();
  await app.end();
}
