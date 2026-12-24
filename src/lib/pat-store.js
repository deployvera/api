import sql from "../config/db.js";
import { lookupOauth, touchOauth } from "./agent-oauth-store.js";
import { withUser } from "./db-context.js";
import { rateLimit } from "./rate-limit.js";
import {
  PAT_MAX_ACTIVE_PER_USER, PAT_RATE_LIMIT_PER_MINUTE,
  generatePatToken, hashPatToken, patDisplayPrefix,
} from "./personal-access-tokens.js";

/** Kimlik doğrulama için SECURITY DEFINER arama (RLS dışı, yalnız geçerli satır). */
export async function lookupPat(hash, kind = "pat") {
  if (kind === "oauth") return lookupOauth(hash);
  const [row] = process.env.INTERNAL_MODE === "true"
    ? await sql`SELECT * FROM pat_authenticate_internal(${hash})`
    : await sql`SELECT * FROM pat_authenticate(${hash})`;
  if (!row) return null;
  return {
    id: row.id, userId: row.user_id, email: row.email, scopes: row.scopes,
    requireDeployApproval: row.require_deploy_approval, label: row.label, kind: "pat",
  };
}

export async function touchPat(id, kind = "pat") {
  if (kind === "oauth") return touchOauth(id);
  await sql`SELECT pat_touch(${id})`;
}

const perTokenLimiter = rateLimit({
  name: "pat", max: PAT_RATE_LIMIT_PER_MINUTE, windowSeconds: 60, keyFrom: (req) => req.pat_rl_key,
});

/** true: devam; false: 429 yanıtı yazıldı. Redis/limitleyici hatası çağırana fırlar (503). */
export function limitPat(req, res, patId) {
  req.pat_rl_key = patId;
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (value) => { if (!settled) { settled = true; resolve(value); } };
    res.once("finish", () => done(false));
    Promise.resolve(perTokenLimiter(req, res, () => done(true))).catch(reject);
  });
}

export const patStore = { lookup: lookupPat, touch: touchPat, limit: limitPat };

export async function listActiveTokens(userId) {
  return withUser(userId, (tx) => tx`
    SELECT id, name, token_prefix, scopes, created_at, expires_at, last_used_at, require_deploy_approval
    FROM personal_access_tokens
    WHERE user_id = ${userId} AND revoked_at IS NULL AND expires_at > now()
    ORDER BY created_at DESC
  `);
}

/** -> { token, row } | { code: "TOKEN_LIMIT" } */
export async function createToken(userId, { name, scopes, expiresInDays, requireDeployApproval = false }) {
  const token = generatePatToken();
  return withUser(userId, async (tx) => {
    // Aynı kullanıcının eşzamanlı oluşturmaları limiti aşamasın.
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`pat:${userId}`}, 0))`;
    const [{ count }] = await tx`
      SELECT count(*)::int AS count FROM personal_access_tokens
      WHERE user_id = ${userId} AND revoked_at IS NULL AND expires_at > now()
    `;
    if (count >= PAT_MAX_ACTIVE_PER_USER) return { code: "TOKEN_LIMIT" };
    const [row] = await tx`
      INSERT INTO personal_access_tokens (user_id, name, token_prefix, token_hash, scopes, expires_at, require_deploy_approval)
      VALUES (${userId}, ${name}, ${patDisplayPrefix(token)}, ${hashPatToken(token)}, ${scopes},
              now() + make_interval(days => ${expiresInDays}), ${requireDeployApproval})
      RETURNING id, name, token_prefix, scopes, created_at, expires_at, last_used_at, require_deploy_approval
    `;
    return { token, row };
  });
}

export async function revokeToken(userId, id) {
  return withUser(userId, async (tx) => {
    const rows = await tx`
      UPDATE personal_access_tokens SET revoked_at = now()
      WHERE id = ${id} AND user_id = ${userId} AND revoked_at IS NULL
      RETURNING id
    `;
    return rows.length > 0;
  });
}
