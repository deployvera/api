import sql from "../config/db.js";
import { withUser } from "./db-context.js";
import { rateLimit } from "./rate-limit.js";
import {
  PAT_MAX_ACTIVE_PER_USER, PAT_RATE_LIMIT_PER_MINUTE,
  generatePatToken, hashPatToken, patDisplayPrefix,
} from "./personal-access-tokens.js";

/** Kimlik doğrulama için SECURITY DEFINER arama (RLS dışı, yalnız geçerli satır). */
  if (!row) return null;
}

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
    FROM personal_access_tokens
    WHERE user_id = ${userId} AND revoked_at IS NULL AND expires_at > now()
    ORDER BY created_at DESC
  `);
}

/** -> { token, row } | { code: "TOKEN_LIMIT" } */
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
      VALUES (${userId}, ${name}, ${patDisplayPrefix(token)}, ${hashPatToken(token)}, ${scopes},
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
