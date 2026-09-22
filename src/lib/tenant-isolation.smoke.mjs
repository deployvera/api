import assert from "node:assert/strict";
import postgres from "postgres";
import sql from "../config/db.js";
import redisClient from "../config/redis.js";
import { withUser } from "./db-context.js";
import { findDeployment } from "./deployments.js";
import { findService } from "./services.js";

const owner = postgres({
  host: process.env.DB_HOST || "127.0.0.1",
  port: Number(process.env.DB_PORT || 5432),
  database: process.env.DB_NAME || "hosting",
  username: process.env.DB_OWNER || "tiramisu",
  password: process.env.DB_OWNER_PASSWORD || "ci_owner_password",
});
const marker = `tenant-isolation-${Date.now()}`;

try {
  const [alice, bob] = await Promise.all(["alice", "bob"].map(async (name) => {
    const [row] = await owner`
      INSERT INTO users (email, password, status, email_verified)
      VALUES (${`${marker}-${name}@example.invalid`}, 'not-a-real-hash', 'ACTIVE', true)
      RETURNING id
    `;
    return row;
  }));
  const [service] = await owner`
    INSERT INTO services (
      user_id, plan_id, status, billing_cycle, unit_price, currency,
      cpu_limit, memory_mb, disk_gb, app_quota
    ) VALUES (${alice.id}, 'container-basic', 'ACTIVE', 'MONTHLY', 1, 'TRY', 1, 512, 5, 1)
    RETURNING id
  `;
  const [deployment] = await owner`
    INSERT INTO deployments (service_id, user_id, name, repo_url, coolify_app_uuid, status)
    VALUES (${service.id}, ${alice.id}, 'private-a', 'https://github.com/example/private-a',
            ${`isolation-${Date.now()}`}, 'STOPPED') RETURNING id
  `;
  const [invoice] = await owner`
    INSERT INTO invoices (user_id, service_id, number, due_at)
    VALUES (${alice.id}, ${service.id}, ${`ISO-${Date.now()}`}, NOW() + INTERVAL '1 day') RETURNING id
  `;
  const [ticket] = await owner`
    INSERT INTO tickets (user_id, department, subject)
    VALUES (${alice.id}, 'TECHNICAL', 'Isolation test') RETURNING id
  `;
  const [message] = await owner`
    INSERT INTO ticket_messages (ticket_id, sender_id, sender_role, author_name, body)
    VALUES (${ticket.id}, ${alice.id}, 'CUSTOMER', 'Alice', 'private message') RETURNING id
  `;
  const [database] = await owner`
    INSERT INTO managed_databases (
      user_id, service_id, name, engine, database_name, username,
      password_encrypted, coolify_uuid, status
    ) VALUES (
      ${alice.id}, ${service.id}, 'alice-db', 'POSTGRESQL', 'alice_db', 'alice',
      'encrypted-placeholder', ${`isolation-db-${Date.now()}`}, 'STOPPED'
    ) RETURNING id
  `;
  const [connection] = await owner`
    INSERT INTO database_connections (
      user_id, service_id, deployment_id, engine, host, port,
      database_name, username, password_encrypted
    ) VALUES (
      ${alice.id}, ${service.id}, ${deployment.id}, 'pgsql', 'db.internal', 5432,
      'alice', 'alice', 'encrypted-placeholder'
    ) RETURNING id
  `;
  await owner`
    INSERT INTO trial_claims (user_id, email_canonical, network_fingerprint)
    VALUES (${alice.id}, ${`${marker}-alice@example.invalid`}, ${"a".repeat(64)})
  `;

  assert.equal(await findService(bob.id, service.id), undefined);
  assert.equal(await findDeployment(bob.id, deployment.id), undefined);

  const hidden = await withUser(bob.id, async (tx) => ({
    services: await tx`SELECT id FROM services WHERE id = ${service.id}`,
    deployments: await tx`SELECT id FROM deployments WHERE id = ${deployment.id}`,
    invoices: await tx`SELECT id FROM invoices WHERE id = ${invoice.id}`,
    tickets: await tx`SELECT id FROM tickets WHERE id = ${ticket.id}`,
    messages: await tx`SELECT id FROM ticket_messages WHERE id = ${message.id}`,
    databases: await tx`SELECT id FROM managed_databases WHERE id = ${database.id}`,
    connections: await tx`SELECT id FROM database_connections WHERE id = ${connection.id}`,
    changed: await tx`
      UPDATE deployments SET name = 'hijacked' WHERE id = ${deployment.id} RETURNING id
    `,
  }));
  for (const [resource, rows] of Object.entries(hidden)) {
    assert.equal(rows.length, 0, `${resource} must be hidden from the other tenant`);
  }

  const own = await withUser(alice.id, (tx) => tx`
    SELECT id FROM deployments WHERE id = ${deployment.id}
  `);
  assert.equal(own.length, 1, "owner must still see the deployment");
  await assert.rejects(
    () => withUser(bob.id, (tx) => tx`
      SELECT trial_claim_exists_for_user(${alice.id})
    `),
    (error) => error?.code === "42501",
    "SECURITY DEFINER claim helper must reject cross-tenant probes",
  );
  await assert.rejects(
    () => withUser(bob.id, (tx) => tx`
      SELECT trial_claim_reserve_risk(
        ${alice.id}, ${`${marker}-probe@example.invalid`}, ${"b".repeat(64)},
        ${"c".repeat(64)}, 30, 3
      )
    `),
    (error) => error?.code === "42501",
    "SECURITY DEFINER claim reservation must reject another tenant",
  );
  console.log("tenant isolation smoke: services, deployments, invoices, tickets and databases are isolated");
} finally {
  await owner`DELETE FROM trial_claims WHERE email_canonical LIKE ${`${marker}-%`}`;
  await owner`DELETE FROM invoices WHERE user_id IN (SELECT id FROM users WHERE email LIKE ${`${marker}-%`})`;
  await owner`DELETE FROM ticket_messages WHERE sender_id IN (SELECT id FROM users WHERE email LIKE ${`${marker}-%`})`;
  await owner`DELETE FROM tickets WHERE user_id IN (SELECT id FROM users WHERE email LIKE ${`${marker}-%`})`;
  await owner`DELETE FROM users WHERE email LIKE ${`${marker}-%`}`;
  await Promise.all([owner.end(), sql.end(), redisClient.quit()]);
}
