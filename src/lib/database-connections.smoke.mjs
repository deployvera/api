import assert from "node:assert/strict";
import postgres from "postgres";
import sql from "../config/db.js";
import redisClient from "../config/redis.js";
import {
  adminCreateConnection,
  adminDeleteConnection,
  adminGetServiceOwner,
  listConnectionsForUser,
  issueSession,
  DatabaseConnectionError,
} from "./database-connections.js";

const owner = postgres({
  host: process.env.DB_HOST || "127.0.0.1",
  port: Number(process.env.DB_PORT || 5432),
  database: process.env.DB_NAME || "hosting",
  username: process.env.DB_OWNER || "tiramisu",
  password: process.env.POSTGRES_PASSWORD || "ci_owner_password",
});

const marker = `dbadmin-smoke-${Date.now()}`;
const TEST_PLAN = "container-basic";

const makeUser = async (label) => {
  const email = `${marker}-${label}@example.invalid`;
  const [{ id }] = await owner`
    INSERT INTO users (email, password, status, email_verified)
    VALUES (${email}, 'not-a-real-hash', 'ACTIVE', true)
    RETURNING id
  `;
  return id;
};

const makeService = async (userId, status = "ACTIVE") => {
  const [{ id }] = await owner`
    INSERT INTO services (user_id, plan_id, status, billing_cycle, unit_price, currency, app_quota, started_at, period_ends_at)
    SELECT ${userId}, ${TEST_PLAN}, ${status}, 'MONTHLY', p.monthly_price, p.currency, p.app_quota,
           NOW(), NOW() + interval '30 days'
    FROM plans p WHERE p.id = ${TEST_PLAN}
    RETURNING id
  `;
  return id;
};

try {
  const alice = await makeUser("alice");
  const bob = await makeUser("bob");
  const serviceAlice = await makeService(alice, "ACTIVE");

  // --- admin kaydı: gerçek yerel Postgres'e işaret ediyor ------------------
  const connection = await adminCreateConnection({
    userId: alice,
    serviceId: serviceAlice,
    label: "Uygulama veritabanı",
    engine: "pgsql",
    host: "127.0.0.1",
    port: 5432,
    databaseName: "customer_demo_db",
    username: "customer_demo_user",
    password: "customer_demo_pw",
  });
  assert.equal(connection.password_encrypted, undefined, "yanıt şifreyi taşımamalı");
  console.log("✓ admin bağlantı kaydı oluşturuyor, şifre yanıtta yok");

  const owned = await adminGetServiceOwner(serviceAlice);
  assert.equal(owned, alice);
  console.log("✓ admin_get_service_owner doğru kullanıcıyı döndürüyor");

  // --- sahiplik izolasyonu --------------------------------------------------
  const aliceList = await listConnectionsForUser(alice);
  assert.equal(aliceList.length, 1);
  assert.equal(aliceList[0].database_name, "customer_demo_db");
  assert.equal(aliceList[0].host, undefined, "liste host/kullanıcı adı sızdırmamalı");

  const bobList = await listConnectionsForUser(bob);
  assert.equal(bobList.length, 0, "başkasının kaydı listede görünmemeli");
  console.log("✓ kullanıcı yalnızca kendi veritabanı kaydını görüyor");

  await assert.rejects(
    () => issueSession(bob, connection.id),
    (error) => error instanceof DatabaseConnectionError && error.code === "CONNECTION_NOT_FOUND",
    "başkasının bağlantısı için bilet üretilmemeli",
  );
  console.log("✓ başka kullanıcı bilet isteyemiyor (RLS)");

  // --- gerçek bilet + Redis --------------------------------------------------
  const { ticket, expiresInSeconds } = await issueSession(alice, connection.id);
  assert.equal(expiresInSeconds, 45);

  const raw = await redisClient.get(`dbadmin:ticket:${ticket}`);
  assert.ok(raw, "bilet Redis'te durmalı");
  const payload = JSON.parse(raw);
  assert.deepEqual(payload, {
    engine: "pgsql",
    host: "127.0.0.1",
    port: 5432,
    database: "customer_demo_db",
    username: "customer_demo_user",
    password: "customer_demo_pw",
  });
  const ttl = await redisClient.ttl(`dbadmin:ticket:${ticket}`);
  assert.ok(ttl > 0 && ttl <= 45, `TTL makul olmalı, ölçülen: ${ttl}`);
  console.log("✓ bilet Redis'te doğru (çözülmüş) bağlantı bilgisiyle, kısa TTL ile duruyor");

  // Tek kullanımlık: PHP tarafı GETDEL kullanacak, burada aynı davranışı sınıyoruz.
  const consumed = await redisClient.sendCommand(["GETDEL", `dbadmin:ticket:${ticket}`]);
  assert.ok(consumed);
  const gone = await redisClient.get(`dbadmin:ticket:${ticket}`);
  assert.equal(gone, null, "GETDEL sonrası bilet bir daha kullanılamamalı");
  console.log("✓ GETDEL ile bilet tek kullanımlık");

  // --- askıya alınmış hizmette DB erişimi de kesilmeli -----------------------
  await owner`UPDATE services SET status = 'SUSPENDED' WHERE id = ${serviceAlice}`;
  await assert.rejects(
    () => issueSession(alice, connection.id),
    (error) => error instanceof DatabaseConnectionError && error.code === "SERVICE_SUSPENDED",
  );
  console.log("✓ hizmet askıya alınınca veritabanı bileti de reddediliyor");

  await owner`UPDATE services SET status = 'ACTIVE' WHERE id = ${serviceAlice}`;

  // --- admin silme -----------------------------------------------------------
  const deleted = await adminDeleteConnection(connection.id);
  assert.equal(deleted, true);
  assert.equal((await listConnectionsForUser(alice)).length, 0);
  console.log("✓ admin bağlantı kaydını silebiliyor");
} finally {
  await owner`DELETE FROM services WHERE user_id IN (SELECT id FROM users WHERE email LIKE ${`${marker}-%`})`;
  await owner`DELETE FROM users WHERE email LIKE ${`${marker}-%`}`;
  await Promise.all([owner.end(), sql.end(), redisClient.quit()]);
}
