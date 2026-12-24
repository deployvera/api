import assert from "node:assert/strict";
import crypto from "node:crypto";
import postgres from "postgres";

if (process.env.NODE_ENV !== "test" || process.env.DB_HOST !== "127.0.0.1") throw new Error("Local test database required");
process.env.COOLIFY_URL = "https://coolify.example.test";
process.env.COOLIFY_TOKEN = "test-provider-token";
process.env.COOLIFY_SERVER_UUID = "test-server";
const sql = (await import("../config/db.js")).default;
const redis = (await import("../config/redis.js")).default;
const coolify = await import("./coolify.js");
const { removeEnvVar } = await import("./deployments.js");
const { runBillingCycle } = await import("./billing-cron.js");
const owner = postgres({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT),
  database: process.env.DB_NAME, user: process.env.DB_OWNER, password: process.env.DB_OWNER_PASSWORD });
const originalFetch = global.fetch;
const calls = [];
let failStop = false;
global.fetch = async (url, options = {}) => {
  const path = new URL(url).pathname;
  calls.push({ path, method: options.method });
  if (path.endsWith("/envs")) return Response.json([{ uuid: "owned-env", key: "TEST" }]);
  if (path.endsWith("/stop") && failStop) return Response.json({ message: "test stop failure" }, { status: 503 });
  return Response.json({ status: "ok" });
};
const ids = [];
try {
  for (const input of ["../../victim", "..", ".", "..\\..\\victim", "%2e%2e%2fvictim", "env?x=1", "env#x", "env%252f", "", null, ["owned-env"]]) {
    const count = calls.length;
    for (const remove of [coolify.deleteEnv, (id, env) => coolify.deleteResourceEnv("SERVICE", id, env)]) {
      assert.throws(() => remove("owned-app", input), { status: 400 });
    }
    assert.equal(calls.length, count, "Unsafe identifiers must never reach fetch");
  }
  await coolify.deleteEnv("owned-app", "owned-env");
  await coolify.deleteResourceEnv("SERVICE", "owned-service", "env_123-ABC");
  assert.deepEqual(calls.slice(-2), [
    { path: "/api/v1/applications/owned-app/envs/owned-env", method: "DELETE" },
    { path: "/api/v1/services/owned-service/envs/env_123-ABC", method: "DELETE" },
  ]);
  for (const name of ["owner", "other"]) {
    const [row] = await owner`INSERT INTO users (email, password, status, email_verified)
      VALUES (${`${name}-${crypto.randomUUID()}@example.test`}, 'test-only', 'ACTIVE', true) RETURNING id`;
    ids.push(row.id);
  }
  const [service] = await owner`INSERT INTO services (user_id, plan_id, status, billing_cycle, unit_price,
    cpu_limit, memory_mb, disk_gb, app_quota, is_complimentary_grant, period_ends_at)
    VALUES (${ids[0]}, 'container-basic', 'ACTIVE', 'MONTHLY', 0, 1, 512, 5, 1, true, NOW() - interval '2 days') RETURNING id`;
  // Süresi dolan sıradan hediye hizmet ücretli aboneliğe çevrilir (db/255); yalnız pilot ortak hizmeti eski "askıya al + durdur" yolunda kalır.
  await owner`INSERT INTO design_partner_pilots (user_id, service_id, approved_by, project_name, repo_url, starts_at, ends_at)
    VALUES (${ids[0]}, ${service.id}, ${ids[1]}, 'Expiry pilot', 'https://github.com/example/test', NOW() - interval '32 days', NOW() - interval '2 days')`;
  const [deployment] = await owner`INSERT INTO deployments (service_id, user_id, name, repo_url, coolify_app_uuid, status)
    VALUES (${service.id}, ${ids[0]}, 'Test app', 'https://github.com/example/test', 'owned-app', 'LIVE') RETURNING id`;
  await assert.rejects(() => removeEnvVar(ids[1], deployment.id, "owned-env"), { code: "DEPLOYMENT_NOT_FOUND" });
  const beforeForeign = calls.length;
  await assert.rejects(() => removeEnvVar(ids[0], deployment.id, "foreign-env"), { code: "ENV_NOT_FOUND" });
  assert.equal(calls.slice(beforeForeign).some((c) => c.method === "DELETE"), false);
  await removeEnvVar(ids[0], deployment.id, "owned-env");
  const [database] = await owner`INSERT INTO managed_databases (user_id, service_id, name, engine,
    database_name, username, password_encrypted, coolify_uuid, status)
    VALUES (${ids[0]}, ${service.id}, 'Expiry DB', 'POSTGRESQL', 'expiry_test', 'test', 'placeholder', 'expiry-db', 'RUNNING') RETURNING id`;
  failStop = true;
  await runBillingCycle();
  const [suspended] = await owner`SELECT status FROM services WHERE id = ${service.id}`;
  assert.equal(suspended.status, "SUSPENDED");
  assert.ok((await sql`SELECT * FROM complimentary_services_expired()`).some((s) => s.id === service.id), "Failed DB stop must remain eligible for retry");
  failStop = false;
  await runBillingCycle();
  const [stopped] = await owner`SELECT status FROM managed_databases WHERE id = ${database.id}`;
  assert.equal(stopped.status, "STOPPED");
  assert.ok(calls.some((c) => c.path === "/api/v1/databases/expiry-db/stop" && c.method === "POST"));
  assert.ok(calls.some((c) => c.path === "/api/v1/applications/owned-app/stop" && c.method === "POST"));
  assert.equal((await sql`SELECT * FROM complimentary_services_expired()`).some((s) => s.id === service.id), false, "Completed cleanup must not repeat");
  console.log("✓ resources: traversal/alias rejection, legitimate provider paths, tenant/env membership, expiry stop and failed-stop retry");
} finally {
  global.fetch = originalFetch;
  await owner`DELETE FROM design_partner_pilots WHERE user_id = ANY(${ids}::uuid[])`;
  for (const id of ids) await owner`DELETE FROM users WHERE id = ${id}`;
  await Promise.all([owner.end(), sql.end(), redis.quit()]);
}
