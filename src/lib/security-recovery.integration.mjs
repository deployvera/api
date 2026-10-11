import assert from "node:assert/strict";
import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import postgres from "postgres";

if (process.env.NODE_ENV !== "test" || process.env.DB_HOST !== "127.0.0.1") {
  throw new Error("Security recovery tests require a local test database");
}
const sql = (await import("../config/db.js")).default;
const redis = (await import("../config/redis.js")).default;
const passwords = await import("./password-reset.js");
const mfa = await import("./mfa.js");
const mobile = await import("./admin-mobile.js");
const { credentialProof } = await import("./login-challenge.js");
const owner = postgres({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT),
  database: process.env.DB_NAME, user: process.env.DB_OWNER, password: process.env.DB_OWNER_PASSWORD });
const ids = [];
const keys = [];
const oldPassword = "Old-credential-test-only-123";
const newPassword = "New-credential-test-only-456";
const testPublicKey = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey
  .export({ type: "spki", format: "der" }).toString("base64");
const invalidGrant = (error) => error.code === "CHALLENGE_INVALID";
async function user(role = "user") {
  const hash = bcrypt.hashSync(oldPassword, 10);
  const [row] = await owner`INSERT INTO users (email, password, role, status, email_verified)
    VALUES (${`recovery-${crypto.randomUUID()}@example.test`}, ${hash}, ${role}, 'ACTIVE', true) RETURNING id`;
  ids.push(row.id);
  return { id: row.id, credential: credentialProof(hash) };
}
async function challenge(account, kind = "change") {
  const grant = await (kind === "change" ? passwords.createChangeChallenge : mfa.createChallenge)(account.id, account.credential);
  keys.push(`${kind === "change" ? "pwchange" : "mfa:challenge"}:${grant.token}`);
  return grant.token;
}
async function recover(id) {
  const raw = crypto.randomBytes(32).toString("base64url");
  await sql`SELECT auth_reset_create(${id}, ${crypto.createHash("sha256").update(raw).digest("hex")},
    ${new Date(Date.now() + 60000)}, ${"127.0.0.1"})`;
  await passwords.completeReset(raw, newPassword);
}
async function authorizedPairing(id) {
  const [{ password }] = await owner`SELECT password FROM users WHERE id = ${id}`;
  return mobile.createPairing(id, { credential: credentialProof(password) });
}
async function authenticated(token, read = false) {
  let next = false;
  const res = { status() { return this; }, json() { return this; } };
  await (read ? mobile.requireMobileDashboard : mobile.requireMobileAdmin)(
    { headers: { authorization: `${read ? "MobileRead" : "Mobile"} ${token}` } }, res, () => { next = true; });
  return next;
}
try {
  const account = await user();
  const token = await challenge(account);
  const consumed = await passwords.consumeChangeChallenge(token);
  await recover(account.id);
  await assert.rejects(() => passwords.forceSetPassword(account.id, oldPassword + "attacker", consumed.credential), invalidGrant,
    "Recovery between consumption and password write must win");
  const [{ password }] = await owner`SELECT password FROM users WHERE id = ${account.id}`;
  assert.ok(bcrypt.compareSync(newPassword, password));

  for (const kind of ["change", "mfa"]) {
    const a = await user();
    const grant = await challenge(a, kind);
    await recover(a.id);
    await assert.rejects(() => (kind === "change" ? passwords.consumeChangeChallenge : mfa.consumeChallenge)(grant), invalidGrant);
  }
  const legacy = crypto.randomBytes(32).toString("base64url");
  keys.push(`pwchange:${legacy}`);
  await redis.set(`pwchange:${legacy}`, account.id, { EX: 600 });
  await assert.rejects(() => passwords.consumeChangeChallenge(legacy), invalidGrant, "Unbound legacy grants must fail closed");

  const legitimate = await user();
  const legitimateToken = await challenge(legitimate);
  let fresh = await passwords.consumeChangeChallenge(legitimateToken);
  await assert.rejects(() => passwords.forceSetPassword(fresh.userId, "short", fresh.credential), { code: "PASSWORD_TOO_SHORT" });
  fresh = await passwords.consumeChangeChallenge(legitimateToken);
  await assert.rejects(() => passwords.forceSetPassword(fresh.userId, oldPassword, fresh.credential), { code: "PASSWORD_SAME" });
  fresh = await passwords.consumeChangeChallenge(legitimateToken);
  await passwords.forceSetPassword(fresh.userId, newPassword, fresh.credential);
  await assert.rejects(() => passwords.consumeChangeChallenge(legitimateToken), invalidGrant,
    "Successful password change must invalidate the grant");
  assert.ok(await passwords.verifyCurrentPassword(fresh.userId, newPassword), "Legitimate forced change remains usable");
  const inactive = await user();
  const inactiveGrant = await passwords.consumeChangeChallenge(await challenge(inactive));
  await owner`UPDATE users SET status = 'SUSPENDED' WHERE id = ${inactive.id}`;
  await assert.rejects(() => passwords.forceSetPassword(inactive.id, newPassword, inactiveGrant.credential), invalidGrant);

  for (const mode of ["reset", "change", "temporary", "forced"]) {
    const admin = await user("admin");
    const device = await mobile.enroll((await authorizedPairing(admin.id)).code, "Test phone", testPublicKey);
    const pending = await authorizedPairing(admin.id);
    await owner`UPDATE admin_mobile_devices SET push_token = 'test-push' WHERE id = ${device.device.id}`;
    assert.ok(await authenticated(device.token));
    assert.ok(await authenticated(device.dashboardToken, true));
    if (mode === "reset") await recover(admin.id);
    if (mode === "change") await passwords.changePassword(admin.id, oldPassword, newPassword);
    if (mode === "temporary") await passwords.assignTempPassword(admin.id);
    if (mode === "forced") await passwords.forceSetPassword(admin.id, newPassword, admin.credential);
    assert.equal(await authenticated(device.token), false, mode);
    assert.equal(await authenticated(device.dashboardToken, true), false, mode);
    assert.equal(await mobile.enroll(pending.code, "Stolen pairing", testPublicKey), null, mode);
    const [row] = await owner`SELECT revoked_reason, push_token FROM admin_mobile_devices WHERE id = ${device.device.id}`;
    assert.equal(row.revoked_reason, "PASSWORD_CHANGED");
    assert.equal(row.push_token, null);
    const replacement = await mobile.enroll((await authorizedPairing(admin.id)).code, "New phone", testPublicKey);
    assert.ok(await authenticated(replacement.token), "Newly authorized pairing remains usable");
  }

  // Hold the user lock so enrollment races with a password write deterministically.
  const racing = await user("admin");
  const pairing = await authorizedPairing(racing.id);
  let enrollment;
  await owner.begin(async (tx) => {
    await tx`SELECT id FROM users WHERE id = ${racing.id} FOR UPDATE`;
    enrollment = mobile.enroll(pairing.code, "Racing phone", testPublicKey);
    await tx`UPDATE users SET password = ${bcrypt.hashSync(newPassword, 10)} WHERE id = ${racing.id}`;
  });
  assert.equal(await enrollment, null, "Recovery must prevent a pending enrollment from creating surviving authority");
  // A consumed browser approval, or an authenticated mobile device, must not
  // recreate pairing authority after waiting behind recovery's user lock.
  const stale = await user("admin");
  const priorDevice = await mobile.enroll((await authorizedPairing(stale.id)).code, "Old phone", testPublicKey);
  const approval = await mfa.grantActionReauth(stale.id, "POST", "/admin/mobile-devices/pairing", stale.credential);
  const proof = await mfa.consumeActionReauth(stale.id, approval.token, "POST", "/admin/mobile-devices/pairing");
  assert.equal(proof, stale.credential);
  let waiting;
  await owner.begin(async (tx) => {
    await tx`UPDATE users SET password = ${bcrypt.hashSync(newPassword, 10)} WHERE id = ${stale.id}`;
    waiting = [
      mobile.createPairing(stale.id, { credential: proof }),
      mobile.createPairing(stale.id, { deviceId: priorDevice.device.id }),
    ].map((operation) => operation.then(() => false, () => true));
    // Both transactions must have attempted the user lock before recovery commits.
    for (let attempt = 0; attempt < 100; attempt++) {
      await tx`SELECT pg_stat_clear_snapshot()`;
      const [{ count }] = await tx`SELECT count(*)::int AS count FROM pg_stat_activity
        WHERE usename = 'hosting_app' AND wait_event_type = 'Lock' AND query LIKE '%auth_lock_mobile_admin%'`;
      if (count === 2) break;
      if (attempt === 99) throw new Error("Pairing requests did not reach the recovery lock");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  });
  assert.deepEqual(await Promise.all(waiting), [true, true]);
  assert.equal((await owner`SELECT id FROM admin_mobile_pairings WHERE admin_id = ${stale.id}`).length, 0);
  await assert.rejects(() => mobile.createPairing(stale.id), /Fresh pairing approval/);
  assert.ok(await mobile.enroll((await authorizedPairing(stale.id)).code, "Fresh phone", testPublicKey));
  console.log("✓ recovery: stale/legacy/replayed grants, atomic write race, inactive accounts, mobile/read/pairing/push revocation and legitimate controls");
} finally {
  if (keys.length) await redis.del(keys);
  for (const id of ids) await owner`DELETE FROM users WHERE id = ${id}`;
  await Promise.all([owner.end(), sql.end(), redis.quit()]);
}
