// Panel-API eşdeğerliği, veritabanı tarafı (db/202): yönetim paneli sonlandırılmış hizmette durum düğmesi
// göstermez; doğrudan API çağrısıyla TERMINATED hizmet geri açılamamalı. Yalnız yerel test veritabanı.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import postgres from "postgres";

if (process.env.NODE_ENV !== "test" || process.env.DB_HOST !== "127.0.0.1") throw new Error("Local test database required");
const sql = (await import("../config/db.js")).default;
const redis = (await import("../config/redis.js")).default;
const admin = await import("./admin.js");
const owner = postgres({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), database: process.env.DB_NAME,
  user: process.env.DB_OWNER_USER || process.env.DB_OWNER, password: process.env.DB_OWNER_PASSWORD });
const ids = [];
try {
  const [user] = await owner`INSERT INTO users (email, password, role, status, email_verified)
    VALUES (${`parity-${crypto.randomUUID()}@example.test`}, 'x', 'user', 'ACTIVE', true) RETURNING id`;
  ids.push(user.id);
  const [plan] = await owner`SELECT id FROM plans WHERE kind = 'CONTAINER' ORDER BY id LIMIT 1`;
  const mk = async (status) => (await owner`INSERT INTO services(user_id, plan_id, unit_price, status)
    VALUES (${user.id}, ${plan.id}, 0, ${status}) RETURNING id`)[0].id;

  const terminated = await mk("TERMINATED");
  for (const status of ["ACTIVE", "SUSPENDED", "CANCELLED"]) {
    await assert.rejects(admin.setServiceStatus(terminated, status), /SERVICE_TERMINATED/, `TERMINATED -> ${status}`);
  }
  const [{ status: still }] = await owner`SELECT status FROM services WHERE id = ${terminated}`;
  assert.equal(still, "TERMINATED");
  assert.equal((await admin.setServiceStatus(terminated, "TERMINATED")).status, "TERMINATED", "idempotent re-terminate");

  // Diğer geçişler eskisi gibi çalışır.
  const active = await mk("ACTIVE");
  assert.equal((await admin.setServiceStatus(active, "SUSPENDED")).status, "SUSPENDED");
  assert.equal((await admin.setServiceStatus(active, "ACTIVE")).status, "ACTIVE");
  const cancelled = await admin.setServiceStatus(active, "TERMINATED");
  assert.equal(cancelled.status, "TERMINATED");
  assert.ok(cancelled.cancelled_at, "terminate stamps cancelled_at");
  await assert.rejects(admin.setServiceStatus(crypto.randomUUID(), "ACTIVE"), /hizmet bulunamadı/);
  await assert.rejects(admin.setServiceStatus(active, "BOGUS"), /geçersiz durum/);
  console.log("✓ admin service status: TERMINATED is final (db/202), other transitions unchanged");
} finally {
  if (ids.length) await owner`DELETE FROM services WHERE user_id = ANY(${ids})`;
  if (ids.length) await owner`DELETE FROM users WHERE id = ANY(${ids})`;
  await owner.end(); await sql.end(); redis.disconnect?.();
}
