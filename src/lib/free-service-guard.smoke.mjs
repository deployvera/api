import assert from "node:assert/strict";
import crypto from "node:crypto";
import postgres from "postgres";

if (
  process.env.NODE_ENV !== "test" ||
  !["127.0.0.1", "localhost", "::1"].includes(process.env.DB_HOST || "")
) {
  throw new Error("Bu test yalnız NODE_ENV=test ve loopback PostgreSQL üzerinde çalıştırılabilir");
}

const sql = postgres({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT || 5432),
  database: process.env.DB_NAME,
  username: process.env.DB_OWNER || "tiramisu",
  password: process.env.DB_OWNER_PASSWORD,
  max: 1,
});

const suffix = crypto.randomBytes(8).toString("hex");
const regularEmail = `free-guard-user-${suffix}@example.test`;
const adminEmail = `free-guard-admin-${suffix}@example.test`;

  const [user] = await sql`
    INSERT INTO users (email, password, role, status, email_verified)
    VALUES (${email}, 'not-a-real-login-hash', ${role}, 'ACTIVE', true)
    RETURNING id
  `;
  const [service] = await sql`
    INSERT INTO services (
      user_id, plan_id, label, status, billing_cycle, unit_price, currency,
    ) VALUES (
      ${user.id}, 'container-standard', 'free guard smoke', 'PENDING', 'MONTHLY', 0, 'TRY',
    ) RETURNING id
  `;
  const [invoice] = await sql`
    SELECT * FROM invoice_create_for_service(
      ${service.id}, 'free guard smoke', 0, 20, 7, NOW(), NOW() + interval '1 month'
    )
  `;
  return { user, service, invoice };
}

try {
  const regular = await seed("user", regularEmail);
  await assert.rejects(
    () => sql`SELECT invoice_mark_paid(${regular.invoice.id}, 'MANUAL', 'smoke', NULL)`,
    /FREE_PAYMENT_FORBIDDEN/,
  );
  const [regularState] = await sql`
    SELECT i.status AS invoice_status, s.status AS service_status
    FROM invoices i JOIN services s ON s.id = i.service_id
    WHERE i.id = ${regular.invoice.id}
  `;
  assert.equal(regularState.invoice_status, "UNPAID");
  assert.equal(regularState.service_status, "PENDING");

  const admin = await seed("admin", adminEmail);
  const [{ invoice_mark_paid: paid }] = await sql`
    SELECT invoice_mark_paid(${admin.invoice.id}, 'MANUAL', 'smoke', NULL)
  `;
  assert.equal(paid, true);
  const [adminState] = await sql`
    SELECT i.status AS invoice_status, s.status AS service_status
    FROM invoices i JOIN services s ON s.id = i.service_id
    WHERE i.id = ${admin.invoice.id}
  `;
  assert.equal(adminState.invoice_status, "PAID");
  assert.equal(adminState.service_status, "ACTIVE");

} finally {
  await sql`
    DELETE FROM payment_attempts
  `;
  await sql`
    DELETE FROM payments
  `;
  await sql`
    DELETE FROM invoices
  `;
  await sql`
    DELETE FROM services
  `;
  await sql.end();
}
