import crypto from "crypto";
import sql from "../config/db.js";
import redisClient from "../config/redis.js";
import { withUser } from "./db-context.js";
import { actionPayload, importDevicePublicKey, sha256, verifyActionSignature } from "./mobile-signature.js";

const hash = (value) => crypto.createHash("sha256").update(value).digest("hex");
const pairingCode = () => crypto.randomBytes(18).toString("base64url");
const deviceToken = () => crypto.randomBytes(32).toString("base64url");
export const dashboardCounts = (counts) => Object.fromEntries([
  "users", "active_users", "pending_users", "services", "active_services", "deployments",
  "live_deployments", "building_deployments", "failed_deployments", "unpaid_invoices",
].map((key) => [key, counts[key]]));
export async function createPairing(adminId, { credential, deviceId } = {}) {
  const code = pairingCode();
  const replacedPending = await sql.begin(async (tx) => {
    const [{ allowed }] = await tx`SELECT auth_lock_mobile_admin(${adminId}) AS allowed`;
    if (!allowed) throw new Error("Active administrator required");
    const [authority] = deviceId
      ? await tx`SELECT EXISTS(SELECT 1 FROM admin_mobile_devices WHERE id = ${deviceId}
          AND admin_id = ${adminId} AND revoked_at IS NULL) AS current`
      : await tx`SELECT auth_credential_matches(${adminId}, ${credential || ""}) AS current`;
    if (!authority.current) throw new Error("Fresh pairing approval required");
    const [previous] = await tx`
      SELECT EXISTS(
        SELECT 1 FROM admin_mobile_pairings
        WHERE admin_id = ${adminId} AND consumed_at IS NULL AND expires_at > now()
      ) AS active
    `;
    await tx`
      DELETE FROM admin_mobile_pairings
      WHERE admin_id = ${adminId} OR expires_at <= now() OR consumed_at IS NOT NULL
    `;
    await tx`
      INSERT INTO admin_mobile_pairings (admin_id, code_hash, expires_at)
      VALUES (${adminId}, ${hash(code)}, now() + interval '10 minutes')
    `;
    return Boolean(previous?.active);
  });
  return { code, expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(), replacedPending };
}

export async function enroll(code, label, publicKey) {
  const safeLabel = String(label || "Yönetici telefonu").trim().slice(0, 80) || "Yönetici telefonu";
  const publicKeyPem = importDevicePublicKey(publicKey);
  const token = deviceToken();
  const dashboardToken = deviceToken();
  const device = await sql.begin(async (tx) => {
    const [pending] = await tx`
      SELECT admin_id FROM admin_mobile_pairings WHERE code_hash = ${hash(code)}
        AND consumed_at IS NULL AND expires_at > now()
    `;
    if (!pending) return null;
    const [{ allowed }] = await tx`SELECT auth_lock_mobile_admin(${pending.admin_id}) AS allowed`;
    if (!allowed) return null;
    const [pairing] = await tx`
      SELECT id, admin_id FROM admin_mobile_pairings
      WHERE code_hash = ${hash(code)} AND consumed_at IS NULL AND expires_at > now()
      FOR UPDATE
    `;
    if (!pairing) return null;
    await tx`UPDATE admin_mobile_pairings SET consumed_at = now() WHERE id = ${pairing.id}`;
    await tx`
      UPDATE admin_mobile_devices
      SET revoked_at = now(), revoked_reason = 'REPLACED_BY_NEW_DEVICE', push_token = NULL
      WHERE admin_id = ${pairing.admin_id} AND revoked_at IS NULL
    `;
    const [created] = await tx`
      INSERT INTO admin_mobile_devices (
        admin_id, label, token_hash, dashboard_token_hash, public_key_pem, signing_key_created_at,
        legacy_authorize_until, last_seen_at
      )
      VALUES (
        ${pairing.admin_id}, ${safeLabel}, ${hash(token)}, ${hash(dashboardToken)}, ${publicKeyPem},
        now(), null, now()
      )
      RETURNING id, admin_id, label, created_at
    `;
    return created;
  });
  return device ? { device, token, dashboardToken } : null;
}

export async function requireMobileAdmin(req, res, next) {
  return authenticateDevice(req, res, next, false);
}

export async function requireMobileDashboard(req, res, next) {
  return authenticateDevice(req, res, next, true);
}

async function authenticateDevice(req, res, next, dashboardOnly) {
  const value = String(req.headers.authorization || "");
  const prefix = dashboardOnly ? "MobileRead " : "Mobile ";
  const token = value.startsWith(prefix) ? value.slice(prefix.length) : "";
  if (!token || token.length < 40) return res.status(401).json({ status: "Mobile device authentication required", code: "MOBILE_AUTH_REQUIRED" });
  try {
    const [device] = await sql`
      SELECT id, admin_id FROM admin_mobile_devices
      WHERE ${sql(dashboardOnly ? "dashboard_token_hash" : "token_hash")} = ${hash(token)} AND revoked_at IS NULL
      LIMIT 1
    `;
    if (!device) return res.status(401).json({ status: "Mobile device is not authorized", code: "MOBILE_AUTH_REQUIRED" });
    const [row] = await withUser(device.admin_id, (tx) => tx`
      SELECT d.id AS device_id, d.label, d.public_key_pem, d.legacy_authorize_until, u.id, u.email
      FROM admin_mobile_devices d
      JOIN users u ON u.id = d.admin_id
      WHERE d.id = ${device.id}
        AND d.revoked_at IS NULL
        AND u.role = 'admin'
        AND u.status = 'ACTIVE'
      LIMIT 1
    `);
    if (!row) return res.status(401).json({ status: "Mobile device is not authorized", code: "MOBILE_AUTH_REQUIRED" });
    await sql`UPDATE admin_mobile_devices SET last_seen_at = now() WHERE id = ${row.device_id}`;
    req.user = { id: row.id, email: row.email, role: "admin" };
    req.admin = { id: row.id, email: row.email };
    req.mobileDevice = { id: row.device_id, label: row.label, publicKeyPem: row.public_key_pem,
      legacyAuthorizeUntil: row.legacy_authorize_until, dashboardOnly };
    return next();
  } catch (error) {
    console.error("[mobile-admin] cihaz doğrulaması başarısız:", error.message);
    return res.status(503).json({ status: "Mobile administration unavailable", code: "MOBILE_AUTH_UNAVAILABLE" });
  }
}

const ACTION_CHALLENGE_TTL_SECONDS = 90;
const challengeKey = (deviceId, nonce) => `mobile:action-challenge:${deviceId}:${sha256(nonce)}`;
const validBodyHash = (value) => /^[a-f0-9]{64}$/.test(String(value || ""));

export function validActionScope(method, path) {
  return ["POST", "PATCH", "PUT", "DELETE"].includes(String(method).toUpperCase())
    && /^\/(?:admin|mobile\/admin)\/[a-zA-Z0-9_./%-]+$/.test(String(path))
    && String(path).length <= 500
    && !String(path).includes("..")
    && !String(path).endsWith("/authorize")
    && !String(path).endsWith("/challenge");
}

export async function createActionChallenge(req, method, path, bodyHash) {
  const normalized = { method: String(method).toUpperCase(), path: String(path), bodyHash: String(bodyHash).toLowerCase() };
  if (!req.mobileDevice.publicKeyPem) {
    const error = new Error("Device signing key is required");
    error.code = "MOBILE_SIGNING_REQUIRED";
    throw error;
  }
  if (!validActionScope(normalized.method, normalized.path) || !validBodyHash(normalized.bodyHash)) {
    const error = new Error("Invalid action scope");
    error.code = "INVALID_ACTION_SCOPE";
    throw error;
  }
  const nonce = crypto.randomBytes(32).toString("base64url");
  const payload = actionPayload({ nonce, ...normalized });
  await redisClient.set(challengeKey(req.mobileDevice.id, nonce), JSON.stringify({ ...normalized, payload }), {
    EX: ACTION_CHALLENGE_TTL_SECONDS,
  });
  return { nonce, payload, expiresInSeconds: ACTION_CHALLENGE_TTL_SECONDS };
}

const CONSUME_CHALLENGE = `
  local value = redis.call('GET', KEYS[1])
  if value then redis.call('DEL', KEYS[1]) end
  return value or 0
`;

export async function verifyActionChallenge(req, nonce, signature) {
  if (!req.mobileDevice.publicKeyPem || !/^[A-Za-z0-9_-]{40,100}$/.test(String(nonce || ""))) return null;
  const stored = await redisClient.eval(CONSUME_CHALLENGE, {
    keys: [challengeKey(req.mobileDevice.id, nonce)], arguments: [],
  });
  if (typeof stored !== "string") return null;
  const challenge = JSON.parse(stored);
  return verifyActionSignature(req.mobileDevice.publicKeyPem, challenge.payload, signature) ? challenge : null;
}

/** Eski APK eşlemesini bozmadan, bir kez biyometriyle sınırlı özet anahtarı üretir. */
export async function createDashboardSession(req) {
  const token = deviceToken();
  await sql`UPDATE admin_mobile_devices SET dashboard_token_hash = ${hash(token)}
    WHERE id = ${req.mobileDevice.id} AND revoked_at IS NULL`;
  return token;
}

/**
 * Okuma penceresi: açılışta bir kez biyometrik imzayla açılan, cihaza ve yöneticiye bağlı,
 * YALNIZCA salt okuma (GET) için geçerli, süreli ve iptal edilebilir kanıt. Yazma uçları
 * ve eylem kanıtı isteyen hiçbir kapı bu pencereyi kabul etmez (bkz. admin.requireAdminReadWindow).
 * Durum Redis'te tutulur; jeton yalnız SHA-256 özeti olarak saklanır, TTL anahtar süresidir.
 */
const readWindowKey = (deviceId) => `mobile:read-window:${deviceId}`;
export const readWindowTtlSeconds = () => {
  const value = Number(process.env.MOBILE_READ_WINDOW_TTL_SECONDS);
  const ttl = Number.isFinite(value) && value > 0 ? Math.floor(value) : 60 * 60;
  return Math.min(Math.max(ttl, 30), 2 * 60 * 60);
};

export async function openReadWindow(req) {
  const token = deviceToken();
  const windowId = crypto.randomBytes(12).toString("base64url");
  const ttl = readWindowTtlSeconds();
  const expiresAtMs = Date.now() + ttl * 1000;
  const key = readWindowKey(req.mobileDevice.id);
  await redisClient.del(key);
  await redisClient.hSet(key, { h: hash(token), a: String(req.admin.id), j: windowId, e: String(expiresAtMs), n: "0" });
  await redisClient.expire(key, ttl);
  return { token, windowId, expiresInSeconds: ttl, expiresAt: new Date(expiresAtMs).toISOString() };
}

const CONSUME_READ_WINDOW = `
  local h = redis.call('HGET', KEYS[1], 'h')
  if not h or h ~= ARGV[1] then return {-1} end
  if redis.call('HGET', KEYS[1], 'a') ~= ARGV[2] then return {-1} end
  if tonumber(redis.call('HGET', KEYS[1], 'e')) <= tonumber(ARGV[3]) then return {-1} end
  local n = redis.call('HINCRBY', KEYS[1], 'n', 1)
  return {n, redis.call('HGET', KEYS[1], 'j')}
`;

/** Geçerliyse okuma sayacını atomik artırır; {windowId, reads} döner, yoksa null. */
export async function useReadWindow(req, token) {
  if (typeof token !== "string" || !/^[A-Za-z0-9_-]{40,100}$/.test(token)) return null;
  const result = await redisClient.eval(CONSUME_READ_WINDOW, {
    keys: [readWindowKey(req.mobileDevice.id)], arguments: [hash(token), String(req.admin.id), String(Date.now())],
  });
  if (!Array.isArray(result) || Number(result[0]) < 1) return null;
  return { reads: Number(result[0]), windowId: String(result[1]) };
}

/** Pencereyi kapatır; kapanan pencerenin kimliği ve okuma sayısı denetim için döner. */
export async function closeReadWindow(deviceId) {
  const key = readWindowKey(deviceId);
  const [info] = await redisClient.multi().hGetAll(key).del(key).exec();
  return info && info.j ? { windowId: info.j, reads: Number(info.n || 0) } : null;
}

export async function revokeOwnDevice(req) {
  await redisClient.del(readWindowKey(req.mobileDevice.id)).catch(() => {});
  await sql`
    UPDATE admin_mobile_devices
    SET revoked_at = now(), revoked_reason = 'REVOKED_FROM_DEVICE', push_token = NULL
    WHERE id = ${req.mobileDevice.id} AND admin_id = ${req.admin.id} AND revoked_at IS NULL
  `;
}
