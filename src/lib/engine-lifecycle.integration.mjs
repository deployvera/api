import assert from "node:assert/strict";
import crypto from "node:crypto";
import postgres from "postgres";

// Gerçek PostgreSQL + Redis, sahte motor ve Coolify: motor derlemesinin arşive girip geri okunması,
// hizmet askısında durdurma/başlatma ve silmede iş yükünün kapatılması.
if (process.env.NODE_ENV !== "test" || process.env.DB_HOST !== "127.0.0.1") throw new Error("Local test database required");
Object.assign(process.env, {
  ENGINE_RUNTIME_ENABLED: "true", ENGINE_RUNTIME_URL: "http://engine.test", ENGINE_RUNTIME_TOKEN: "tok",
  COOLIFY_URL: "http://coolify.test", COOLIFY_TOKEN: "tok", COOLIFY_SERVER_UUID: "server",
});

let engineDown = false;
let workload = { replicas: 1, current_release: 7, generation: 1, observed_generation: 1 };
let releaseLog = "step 1\nTOKEN=sirsir\nbuild done";
const release = () => ({ id: 7, status: "live", source_ref: "abcdef1234567", created_at: "2026-12-01T10:00:00.000Z", finished_at: "2026-12-01T10:01:00.000Z" });
const calls = [];
globalThis.fetch = async (url, init = {}) => {
  const { host, pathname } = new URL(url);
  const method = init.method || "GET";
  const reply = (status, body = {}) => new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  if (host !== "engine.test") return pathname.includes("/deployments") ? reply(200, []) : reply(404);
  calls.push(`${method} ${pathname}`);
  if (engineDown) return reply(503);
  if (!workload) return reply(404);
  if (method === "DELETE") { workload = null; return reply(204); }
  if (pathname.endsWith("/stop")) workload = { ...workload, replicas: 0 };
  if (pathname.endsWith("/start")) workload = { ...workload, replicas: 1 };
  if (pathname.endsWith("/releases")) return reply(200, [release()]);
  if (pathname.endsWith("/releases/7")) return reply(200, { ...release(), log: releaseLog });
  if (pathname.includes("/releases/")) return reply(404);
  return reply(200, workload);
};

const sql = (await import("../config/db.js")).default;
const redis = (await import("../config/redis.js")).default;
const deployments = await import("./deployments.js");
const { listArchive } = await import("./log-archive.js");
const owner = postgres({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), database: process.env.DB_NAME,
  user: process.env.DB_OWNER, password: process.env.DB_OWNER_PASSWORD });
const until = async (check) => { for (let i = 0; i < 100; i += 1) { if (await check()) return; await new Promise((r) => setTimeout(r, 50)); } assert.fail("zaman aşımı"); };

let userId;
try {
  const [plan] = await owner`SELECT id FROM plans LIMIT 1`;
  [{ id: userId }] = await owner`INSERT INTO users (email, password, role, status, email_verified)
    VALUES (${`engine-${crypto.randomUUID()}@example.test`}, 'x', 'user', 'ACTIVE', true) RETURNING id`;
  const [service] = await owner`INSERT INTO services(user_id,plan_id,unit_price,status) VALUES (${userId},${plan.id},0,'ACTIVE') RETURNING id`;
  const suffix = crypto.randomBytes(6).toString("hex");
  const [{ id }] = await owner`INSERT INTO deployments(user_id,service_id,name,status,runtime,engine_workload_id,coolify_app_uuid)
    VALUES (${userId},${service.id},'engine app','LIVE','ENGINE',${`dv-${suffix}`},${`app${suffix}`}) RETURNING id`;
  const archived = () => listArchive({ deploymentId: id, kind: "BUILD" });

  // Eşitleme bitmiş derlemeyi arşive alır.
  await deployments.syncStatus(userId, id);
  await until(async () => (await archived()).length === 1);
  assert.equal((await archived())[0].buildRef, "engine-7");
  assert.match((await deployments.getBuild(userId, id, "engine-7")).log, /build done/);

  // Motor günlüğü boşalttı: panel arşivden (maskeli) okur.
  releaseLog = "";
  const fromArchive = await deployments.getBuild(userId, id, "engine-7");
  assert.equal(fromArchive.status, "finished");
  assert.equal(fromArchive.commit, "abcdef1");
  assert.match(fromArchive.log, /step 1[\s\S]*build done/);
  assert.doesNotMatch(fromArchive.log, /sirsir/);
  await assert.rejects(deployments.getBuild(userId, id, "engine-99"));

  // Askı: hizmetin dağıtımları durur; yeniden açılınca elle başlatma motoru ayağa kaldırır.
  await deployments.stopAllForService(userId, service.id);
  assert.equal(workload.replicas, 0);
  await deployments.control(userId, id, "start");
  assert.equal(workload.replicas, 1);
  // Askıdaki hizmette çalışır bulunan iş yükü eşitlemede durdurulur.
  await owner`UPDATE services SET status='SUSPENDED' WHERE id=${service.id}`;
  await deployments.syncStatus(userId, id);
  assert.equal(workload.replicas, 0);

  // COOLIFY'a dönmüş satır: geçmiş arşivden görünür, silme motordaki iş yükünü de kapatır.
  await owner`UPDATE deployments SET runtime='COOLIFY' WHERE id=${id}`;
  assert.ok((await deployments.listBuilds(userId, id)).some((build) => build.id === "engine-7"));
  assert.match((await deployments.getBuild(userId, id, "engine-7")).log, /build done/);

  // Motora ulaşılamazsa silme tamamlanmış sayılmaz; satır kalır.
  engineDown = true;
  await assert.rejects(deployments.removeDeployment(userId, id), { code: "RESOURCE_DELETE_FAILED" });
  assert.equal((await owner`SELECT 1 FROM deployments WHERE id=${id}`).length, 1);
  engineDown = false;
  calls.length = 0;
  await deployments.removeDeployment(userId, id);
  assert.ok(calls.includes(`DELETE /v1/workloads/dv-${suffix}`));
  assert.equal((await owner`SELECT 1 FROM deployments WHERE id=${id}`).length, 0);
  assert.equal((await archived()).length, 1, "arşiv kaydı silmeden sonra da durur");
  console.log("engine-lifecycle integration: OK");
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  if (userId) {
    await owner`DELETE FROM deployments WHERE user_id = ${userId}`;
    await owner`DELETE FROM users WHERE id = ${userId}`;
  }
  await owner.end(); await sql.end(); redis.disconnect?.(); redis.destroy?.();
  process.exit(process.exitCode ?? 0);
}
