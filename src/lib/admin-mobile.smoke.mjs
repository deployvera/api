import assert from "node:assert/strict";
import crypto from "node:crypto";
import postgres from "postgres";

if (process.env.NODE_ENV !== "test" || process.env.DB_HOST !== "127.0.0.1") {
  throw new Error("Mobile auth smoke requires a local test database");
}

const sql = (await import("../config/db.js")).default;
const owner = postgres({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT),
  database: process.env.DB_NAME, user: process.env.DB_OWNER_USER || process.env.DB_OWNER, password: process.env.DB_OWNER_PASSWORD });
let adminId;

  const result = { code: 200, next: false };
  const res = { status(code) { result.code = code; return this; }, json() { return this; } };
  return { ...result, req };
}

try {
  const [admin] = await owner`
    INSERT INTO users (email, password, role, status)
    VALUES (${`mobile-${crypto.randomUUID()}@example.test`}, 'test-only', 'admin', 'ACTIVE') RETURNING id
  `;
  adminId = admin.id;
  assert.equal((await sql`SELECT id FROM users WHERE id = ${adminId}`).length, 0,
    "RLS must hide users before the device is authenticated");
  const valid = await authenticate(first.token);
  assert.equal(valid.next, true, "A paired device must authenticate through RLS");
  assert.equal(valid.req.admin.id, adminId);
  assert.equal((await sql`SELECT id FROM users WHERE id = ${adminId}`).length, 0,
    "User context must not leak out of its transaction");
  assert.equal((await authenticate("wrong".repeat(10))).code, 401);
  await owner`UPDATE users SET status = 'SUSPENDED' WHERE id = ${adminId}`;
  assert.equal((await authenticate(first.token)).code, 401, "Suspended admins must be rejected");
  await owner`UPDATE users SET status = 'ACTIVE' WHERE id = ${adminId}`;
  assert.equal((await authenticate(first.token)).code, 401, "Replaced devices must be rejected");
  assert.equal((await authenticate(second.token)).next, true);
  console.log("✓ mobile pairing authenticates with RLS and rejects invalid, suspended, and replaced devices");
} finally {
}
