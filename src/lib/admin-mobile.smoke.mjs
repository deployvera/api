import assert from "node:assert/strict";
import crypto from "node:crypto";
import postgres from "postgres";

if (process.env.NODE_ENV !== "test" || process.env.DB_HOST !== "127.0.0.1") {
  throw new Error("Mobile auth smoke requires a local test database");
}

const sql = (await import("../config/db.js")).default;
const { createPairing, enroll, requireMobileAdmin, requireMobileDashboard, createDashboardSession, dashboardCounts } = await import("./admin-mobile.js");
const adminGuards = await import("./admin.js");
const { grantActionReauth } = await import("./mfa.js");
const redis = (await import("../config/redis.js")).default;
const owner = postgres({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT),
  database: process.env.DB_NAME, user: process.env.DB_OWNER_USER || process.env.DB_OWNER, password: process.env.DB_OWNER_PASSWORD });
let adminId;
const testPublicKey = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey
  .export({ type: "spki", format: "der" }).toString("base64");

async function authenticate(token, dashboard = false) {
  const req = { headers: { authorization: `${dashboard ? "MobileRead" : "Mobile"} ${token}` } };
  const result = { code: 200, next: false };
  const res = { status(code) { result.code = code; return this; }, json() { return this; } };
  await (dashboard ? requireMobileDashboard : requireMobileAdmin)(req, res, () => { result.next = true; });
  return { ...result, req };
}

async function guard(token, middleware, proof, method = "POST") {
  const req = { headers: { authorization: `Mobile ${token}`, "x-admin-reauth": proof },
    method, originalUrl: "/api/admin/users/test/status", params: {}, ip: "127.0.0.1" };
  const result = { code: 200, next: false };
  await new Promise((resolve) => {
    const res = { status(code) { result.code = code; return this; }, json() { resolve(); return this; } };
    middleware(req, res, () => { result.next = true; resolve(); });
  });
  return result;
}

try {
  const [admin] = await owner`
    INSERT INTO users (email, password, role, status)
    VALUES (${`mobile-${crypto.randomUUID()}@example.test`}, 'test-only', 'admin', 'ACTIVE') RETURNING id
  `;
  adminId = admin.id;
  assert.equal((await sql`SELECT id FROM users WHERE id = ${adminId}`).length, 0,
    "RLS must hide users before the device is authenticated");
  const pairing = await createPairing(adminId, { credential: crypto.createHash("sha256").update("test-only").digest("hex") });
  const first = await enroll(pairing.code, "Test phone", testPublicKey);
  assert.equal(await enroll(pairing.code, "Second scan", testPublicKey), null, "Pairing codes are single use");
  const valid = await authenticate(first.token);
  assert.equal(valid.next, true, "A paired device must authenticate through RLS");
  assert.equal(valid.req.admin.id, adminId);
  // Panel-API eşdeğerliği: web TOTP kilidi isterken cihaz jetonu tek başına kilit kapısını açmaz.
  assert.equal((await guard(first.token, adminGuards.requireAdminUnlocked)).code, 401,
    "A device token alone cannot write through unlock-level admin routes");
  assert.equal((await guard(first.token, adminGuards.requireAdminUnlocked, undefined, "GET")).code, 401,
    "A device token alone cannot read unlock-level admin routes without a read window");
  assert.equal((await guard(first.token, adminGuards.requireAdminReauth)).code, 401, "A device token alone cannot open reauth-level (PII/log) reads");
  assert.equal((await guard(first.dashboardToken, adminGuards.requireAdminUnlocked)).code, 401);
  assert.equal((await guard(first.token, adminGuards.requireAdminActionReauth)).code, 401, "A full device token alone cannot mutate admin resources");
  const emptyBodyHash = crypto.createHash("sha256").update(JSON.stringify({})).digest("hex");
  const proof = await grantActionReauth(
    adminId,
    "POST",
    "/admin/users/test/status",
    undefined,
    emptyBodyHash,
  );
  assert.equal((await guard(first.token, adminGuards.requireAdminActionReauth, proof.token)).next, true);
  assert.equal((await guard(first.token, adminGuards.requireAdminActionReauth, proof.token)).code, 401, "Mobile action proof must be single use");
  const unlockProof = await grantActionReauth(adminId, "POST", "/admin/users/test/status", undefined, emptyBodyHash);
  assert.equal((await guard(first.token, adminGuards.requireAdminUnlocked, unlockProof.token)).next, true,
    "A signed device action proof opens unlock-level writes");
  const sanitized = dashboardCounts({ users: 5, revenue_total: 9000, email: "private", deployments: 4 });
  assert.equal(sanitized.users, 5);
  assert.equal("revenue_total" in sanitized, false);
  assert.equal("email" in sanitized, false);
  assert.equal((await authenticate(first.dashboardToken, true)).next, true);
  assert.equal((await authenticate(first.dashboardToken)).code, 401, "Overview key must never grant administration");
  assert.equal((await authenticate(first.token, true)).code, 401, "Scopes use distinct keys");
  const renewedDashboard = await createDashboardSession(valid.req);
  assert.equal((await authenticate(first.dashboardToken, true)).code, 401);
  assert.equal((await authenticate(renewedDashboard, true)).next, true);
  assert.equal((await sql`SELECT id FROM users WHERE id = ${adminId}`).length, 0,
    "User context must not leak out of its transaction");
  assert.equal((await authenticate("wrong".repeat(10))).code, 401);
  await owner`UPDATE users SET status = 'SUSPENDED' WHERE id = ${adminId}`;
  assert.equal((await authenticate(first.token)).code, 401, "Suspended admins must be rejected");
  await owner`UPDATE users SET status = 'ACTIVE' WHERE id = ${adminId}`;
  const second = await enroll((await createPairing(adminId, { credential: crypto.createHash("sha256").update("test-only").digest("hex") })).code, "Replacement phone", testPublicKey);
  assert.equal((await authenticate(first.token)).code, 401, "Replaced devices must be rejected");
  assert.equal((await authenticate(renewedDashboard, true)).code, 401, "Replacement revokes both scopes");
  assert.equal((await authenticate(second.token)).next, true);
  console.log("✓ mobile pairing authenticates with RLS and rejects invalid, suspended, and replaced devices");
} finally {
  if (adminId) {
    await owner`DELETE FROM admin_audit WHERE admin_id = ${adminId}`;
    await owner`DELETE FROM users WHERE id = ${adminId}`;
  }
  await Promise.all([sql.end(), owner.end(), redis.quit()]);
}
