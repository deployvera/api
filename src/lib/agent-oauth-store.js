import sql from "../config/db.js";
import redisClient from "../config/redis.js";
import { withUser } from "./db-context.js";
import {
  OAUTH_CODE_TTL_SECONDS, CIMD_CACHE_SECONDS, generateClientId, hashSecret, isCimdClientId, fetchClientMetadata,
} from "./agent-oauth.js";

/** Yetkilendirme kodu, CIMD önbelleği ve OAuth bağlantı/jeton deposu. Sır değerleri günlüğe yazılmaz. */

// --- İstemciler ---
export async function registerClient({ name, redirectUris }) {
  const clientId = generateClientId();
  await sql`INSERT INTO oauth_clients (client_id, client_name, redirect_uris) VALUES (${clientId}, ${name}, ${redirectUris})`;
  // Hiç bağlantı almamış eski kayıtlar birikmesin.
  void sql`
    DELETE FROM oauth_clients c WHERE c.created_at < now() - interval '14 days'
      AND NOT EXISTS (SELECT 1 FROM oauth_grants g WHERE g.client_id = c.client_id)
  `.catch(() => {});
  return clientId;
}

/** -> { clientId, name, redirectUris, logoUri, kind } | null */
export async function resolveClient(clientId) {
  if (typeof clientId !== "string" || clientId.length > 2048) return null;
  if (/^dvc_[A-Za-z0-9_-]{22,64}$/.test(clientId)) {
    const [row] = await sql`SELECT client_id, client_name, redirect_uris FROM oauth_clients WHERE client_id = ${clientId}`;
    return row ? { clientId: row.client_id, name: row.client_name, redirectUris: row.redirect_uris, logoUri: null, kind: "dcr" } : null;
  }
  if (!isCimdClientId(clientId)) return null;
  const key = `oauth:cimd:${hashSecret(clientId)}`;
  try {
    const cached = await redisClient.get(key);
    if (cached) return JSON.parse(cached);
  } catch { /* önbellek yoksa getir */ }
  const meta = await fetchClientMetadata(clientId);
  if (meta) {
    try { await redisClient.set(key, JSON.stringify(meta), { EX: CIMD_CACHE_SECONDS }); } catch { /* önbellek isteğe bağlı */ }
  }
  return meta;
}

// --- Yetkilendirme kodu (Redis, 60 sn, tek kullanım) ---
const codeKey = (code) => `oauth:code:${hashSecret(code)}`;
const usedKey = (code) => `oauth:code-used:${hashSecret(code)}`;

export const storeCode = (code, record) =>
  redisClient.set(codeKey(code), JSON.stringify(record), { EX: OAUTH_CODE_TTL_SECONDS });

export async function consumeCode(code) {
  const raw = await redisClient.getDel(codeKey(code));
  return raw ? JSON.parse(raw) : null;
}
export const markCodeUsed = (code, info) => redisClient.set(usedKey(code), JSON.stringify(info), { EX: 600 });
export async function usedCodeInfo(code) {
  const raw = await redisClient.get(usedKey(code));
  return raw ? JSON.parse(raw) : null;
}

// --- Bağlantılar ve jetonlar ---
export async function issueGrant(args) {
  const [row] = await sql`
    SELECT * FROM oauth_issue_grant(${args.userId}, ${args.clientId}, ${args.clientName}, ${args.scopes},
      ${args.requireDeployApproval}, ${args.days}, ${args.accessHash}, ${args.accessSeconds}, ${args.refreshHash})`;
  return row ? { grantId: row.grant_id, accessExpiresAt: row.access_expires_at, grantExpiresAt: row.grant_expires_at } : null;
}

export async function refreshTokens(args) {
  const [row] = await sql`
    SELECT * FROM oauth_refresh(${args.refreshHash}, ${args.clientId}, ${args.scopes},
      ${args.newAccessHash}, ${args.accessSeconds}, ${args.newRefreshHash})`;
  return row ? { status: row.status, grantId: row.grant_id, scopes: row.scopes, accessExpiresAt: row.access_expires_at } : { status: "invalid" };
}

export const revokeByToken = (hash, clientId) => sql`SELECT oauth_revoke_by_token(${hash}, ${clientId})`;

export async function lookupOauth(hash) {
  const [row] = await sql`SELECT * FROM oauth_authenticate(${hash})`;
  if (!row) return null;
  return {
    id: row.id, userId: row.user_id, email: row.email, scopes: row.scopes,
    requireDeployApproval: row.require_deploy_approval, label: row.label, kind: "oauth",
  };
}
export const touchOauth = (id) => sql`SELECT oauth_touch(${id})`;

export const listActiveGrants = (userId) => withUser(userId, (tx) => tx`
  SELECT id, client_id, client_name, scopes, require_deploy_approval, created_at, expires_at, last_used_at
  FROM oauth_grants WHERE user_id = ${userId} AND revoked_at IS NULL AND expires_at > now()
  ORDER BY created_at DESC`);

export async function revokeGrant(userId, id) {
  return withUser(userId, async (tx) => (await tx`
    UPDATE oauth_grants SET revoked_at = now() WHERE id = ${id} AND user_id = ${userId} AND revoked_at IS NULL RETURNING id`).length > 0);
}

export const publicGrant = (row) => ({
  id: row.id,
  clientName: row.client_name,
  scopes: row.scopes,
  requireDeployApproval: row.require_deploy_approval,
  createdAt: row.created_at,
  expiresAt: row.expires_at,
  lastUsedAt: row.last_used_at ?? null,
});
