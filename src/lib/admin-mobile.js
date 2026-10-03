import crypto from "crypto";
import sql from "../config/db.js";
import { withUser } from "./db-context.js";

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

  const safeLabel = String(label || "Yönetici telefonu").trim().slice(0, 80) || "Yönetici telefonu";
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
    return next();
  } catch (error) {
    console.error("[mobile-admin] cihaz doğrulaması başarısız:", error.message);
    return res.status(503).json({ status: "Mobile administration unavailable", code: "MOBILE_AUTH_UNAVAILABLE" });
  }
}

/** Eski APK eşlemesini bozmadan, bir kez biyometriyle sınırlı özet anahtarı üretir. */
export async function createDashboardSession(req) {
  const token = deviceToken();
  await sql`UPDATE admin_mobile_devices SET dashboard_token_hash = ${hash(token)}
    WHERE id = ${req.mobileDevice.id} AND revoked_at IS NULL`;
  return token;
}

export async function revokeOwnDevice(req) {
  await sql`
    UPDATE admin_mobile_devices
    SET revoked_at = now(), revoked_reason = 'REVOKED_FROM_DEVICE', push_token = NULL
    WHERE id = ${req.mobileDevice.id} AND admin_id = ${req.admin.id} AND revoked_at IS NULL
  `;
}
