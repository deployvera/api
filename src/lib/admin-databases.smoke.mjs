import assert from "node:assert/strict";
import crypto from "node:crypto";
import postgres from "postgres";

if (process.env.NODE_ENV !== "test" || process.env.DB_HOST !== "127.0.0.1") {
  throw new Error("Database inventory smoke requires a local test database");
}
const sql = (await import("../config/db.js")).default;
const owner = postgres({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT),
  database: process.env.DB_NAME, user: process.env.DB_OWNER_USER || process.env.DB_OWNER, password: process.env.DB_OWNER_PASSWORD });
const marker = crypto.randomUUID();
const userIds = [];
try {
  for (const engine of ["POSTGRESQL", "MONGODB"]) {
    const [user] = await owner`INSERT INTO users (email, password, status)
      VALUES (${`${engine}-${marker}@example.test`}, 'test-only', 'ACTIVE') RETURNING id`;
    userIds.push(user.id);
    const [service] = await owner`INSERT INTO services (user_id, plan_id, status, billing_cycle, unit_price, currency)
      VALUES (${user.id}, 'container-basic', 'ACTIVE', 'MONTHLY', 1, 'TRY') RETURNING id`;
    await owner`INSERT INTO managed_databases (user_id, service_id, name, engine, database_name, username, password_encrypted, coolify_uuid)
      VALUES (${user.id}, ${service.id}, 'standalone', ${engine}, 'test_db', 'test_user', 'never-return-this', ${`${marker}-${engine}`})`;
    if (engine !== "POSTGRESQL") continue;
    const [deployment] = await owner`INSERT INTO deployments (user_id, service_id, name, status)
      VALUES (${user.id}, ${service.id}, 'linked-project', 'STOPPED') RETURNING id`;
    for (const role of ["POSTGRESQL", "REDIS"]) {
      await owner`INSERT INTO deployment_managed_resources (user_id, deployment_id, label, role, coolify_resource_kind, coolify_resource_uuid)
        VALUES (${user.id}, ${deployment.id}, ${role}, ${role}, 'DATABASE', ${`${marker}-resource-${role}`})`;
    }
    await owner`INSERT INTO database_connections (user_id, service_id, deployment_id, label, engine, host, port, database_name, username, password_encrypted, coolify_resource_uuid)
      VALUES (${user.id}, ${service.id}, ${deployment.id}, 'duplicate', 'pgsql', 'private.internal', 5432, 'app_db', 'secret_user', 'never-return-this', ${`${marker}-resource-POSTGRESQL`})`;
    await owner`INSERT INTO database_connections (user_id, service_id, label, engine, host, port, database_name, username, password_encrypted)
      VALUES (${user.id}, ${service.id}, 'external', 'mysql', 'private.internal', 3306, 'external_db', 'secret_user', 'never-return-this')`;
  }
  assert.equal((await sql`SELECT id FROM managed_databases WHERE user_id = ANY(${userIds})`).length, 0,
    "Customer RLS must remain in effect");
  const rows = (await sql`SELECT * FROM admin_database_inventory()`).filter((row) => userIds.includes(row.user_id));
  assert.equal(rows.length, 5, "A synced database connection must not be counted twice");
  assert.deepEqual(rows.map((row) => row.engine).sort(), ["MONGODB", "MYSQL", "POSTGRESQL", "POSTGRESQL", "REDIS"]);
  assert.equal(rows.find((row) => row.source === "DEPLOYMENT").deployment_name, "linked-project");
  for (const row of rows) {
    assert.ok(row.user_email.includes(marker));
    assert.ok(!("password_encrypted" in row) && !("host" in row) && !("username" in row));
  }
  console.log("✓ admin inventory includes owners and all technologies without duplicate resources or connection secrets");
} finally {
  if (userIds.length) await owner`DELETE FROM users WHERE id = ANY(${userIds})`;
  await Promise.all([sql.end(), owner.end()]);
}
