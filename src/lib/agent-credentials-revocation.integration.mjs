import assert from "node:assert/strict";
import crypto from "node:crypto";
import postgres from "postgres";

if (process.env.NODE_ENV !== "test" || process.env.DB_HOST !== "127.0.0.1") throw new Error("Local test database required");
const { revokeAllAgentCredentials } = await import("./agent-credentials-revocation.js");
const redis = (await import("../config/redis.js")).default;
const sqlApp = (await import("../config/db.js")).default;
const owner = postgres({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), database: process.env.DB_NAME,
  user: process.env.DB_OWNER, password: process.env.DB_OWNER_PASSWORD });
const ids = [];
try {
  const mk = async () => {
    const [u] = await owner`INSERT INTO users (email, password, role, status, email_verified)
      VALUES (${`rev-${crypto.randomUUID()}@example.test`}, 'x', 'user', 'ACTIVE', true) RETURNING id`;
    ids.push(u.id);
    const hash = crypto.createHash("sha256").update(crypto.randomUUID()).digest("hex");
    await owner`INSERT INTO personal_access_tokens (user_id, name, token_prefix, token_hash, scopes, expires_at)
      VALUES (${u.id}, 'a', 'dvp_xxxxxxxx', ${hash}, ARRAY['read'], now() + interval '30 days')`;
    await owner`INSERT INTO oauth_grants (user_id, client_id, client_name, scopes, expires_at)
      VALUES (${u.id}, 'dvc_test', 'Test', ARRAY['read'], now() + interval '30 days')`;
    return u.id;
  };
  const victim = await mk(), bystander = await mk();
  // Gitea klon önbelleği: iptal olayı yerel girişi düşürür ve Redis epoch işaretini yazar.
  const { cloneCache } = await import("./gitea-clone-state.js");
  assert.equal(await cloneCache.remember(victim, "token", async () => "cached"), "cached");
  assert.equal(await cloneCache.remember(victim, "token", async () => "reloaded"), "cached");
  const result = await revokeAllAgentCredentials(victim);
  assert.deepEqual(result, { tokens: 1, grants: 1 });
  const live = async (id) => ({
    pat: (await owner`SELECT 1 FROM personal_access_tokens WHERE user_id = ${id} AND revoked_at IS NULL`).length,
    grant: (await owner`SELECT 1 FROM oauth_grants WHERE user_id = ${id} AND revoked_at IS NULL`).length,
  });
  assert.ok(Number(await redis.get(`gitea:clone:epoch:${victim}`)) > 0, "Redis epoch işareti yazıldı");
  assert.equal(await cloneCache.remember(victim, "token", async () => "reloaded"), "reloaded", "iptal sonrası TTL içinde önbellek kullanılmaz");
  await redis.del(`gitea:clone:epoch:${victim}`);
  assert.deepEqual(await live(victim), { pat: 0, grant: 0 });
  assert.deepEqual(await live(bystander), { pat: 1, grant: 1 }, "başka kullanıcı etkilenmemeli");
  assert.deepEqual(await revokeAllAgentCredentials(victim), { tokens: 0, grants: 0 }, "idempotent");
  console.log("✓ revokeAllAgentCredentials: PAT + OAuth bağlantıları iptal, diğer kullanıcı etkilenmez");
} finally {
  if (ids.length) await owner`DELETE FROM users WHERE id = ANY(${ids})`;
  await owner.end(); await sqlApp.end(); redis.disconnect?.();
}
