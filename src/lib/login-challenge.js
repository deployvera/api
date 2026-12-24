import crypto from "node:crypto";
import sql from "../config/db.js";
import redis from "../config/redis.js";

// Bind authority to the password actually verified, not a later database read.
export const credentialProof = (passwordHash) =>
  crypto.createHash("sha256").update(passwordHash).digest("hex");

export async function issueLoginChallenge(prefix, userId, credential, ttl) {
  if (!/^[a-f0-9]{64}$/.test(credential || "")) throw new TypeError("Missing credential proof");
  const token = crypto.randomBytes(32).toString("base64url");
  await redis.set(`${prefix}:${token}`, JSON.stringify({ userId, credential }), { EX: ttl });
  return { token, expiresInSeconds: ttl };
}

export async function consumeLoginChallenge(prefix, token) {
  const raw = await redis.getDel(`${prefix}:${String(token || "")}`);
  return validateLoginChallenge(raw);
}

/**
 * Parola değiştirme jetonunu doğrulama hatasında yakmadan okur.
 * Başarılı yazım eski parola kanıtını geçersiz kıldığı için tekrar kullanım
 * yine auth_set_password_if_current sınırında atomik olarak reddedilir.
 */
export async function inspectLoginChallenge(prefix, token) {
  const raw = await redis.get(`${prefix}:${String(token || "")}`);
  return validateLoginChallenge(raw);
}

async function validateLoginChallenge(raw) {
  if (!raw) return null;
  let grant;
  try { grant = JSON.parse(raw); } catch { return null; }
  if (!grant?.userId || !/^[a-f0-9]{64}$/.test(grant.credential || "")) return null;
  return await credentialIsCurrent(grant) ? grant : null;
}

export async function credentialIsCurrent({ userId, credential }) {
  const [{ current }] = await sql`
    SELECT auth_credential_matches(${userId}, ${credential}) AS current
  `;
  return current;
}
