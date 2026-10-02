import crypto from "crypto";
import sql from "../config/db.js";
import { withUser } from "./db-context.js";

const hash = (value) => crypto.createHash("sha256").update(value).digest("hex");
const pairingCode = () => crypto.randomBytes(18).toString("base64url");
const deviceToken = () => crypto.randomBytes(32).toString("base64url");
  const code = pairingCode();
  const replacedPending = await sql.begin(async (tx) => {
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
  const device = await sql.begin(async (tx) => {
    const [pairing] = await tx`
      SELECT id, admin_id FROM admin_mobile_pairings
      WHERE code_hash = ${hash(code)} AND consumed_at IS NULL AND expires_at > now()
      FOR UPDATE
    `;
    if (!pairing) return null;
    await tx`UPDATE admin_mobile_pairings SET consumed_at = now() WHERE id = ${pairing.id}`;
    await tx`
      UPDATE admin_mobile_devices
      WHERE admin_id = ${pairing.admin_id} AND revoked_at IS NULL
    `;
    const [created] = await tx`
      RETURNING id, admin_id, label, created_at
    `;
    return created;
  });
}

export async function requireMobileAdmin(req, res, next) {
  const value = String(req.headers.authorization || "");
  if (!token || token.length < 40) return res.status(401).json({ status: "Mobile device authentication required", code: "MOBILE_AUTH_REQUIRED" });
  try {
    const [device] = await sql`
      SELECT id, admin_id FROM admin_mobile_devices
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

export async function revokeOwnDevice(req) {
  await sql`
    UPDATE admin_mobile_devices
    WHERE id = ${req.mobileDevice.id} AND admin_id = ${req.admin.id} AND revoked_at IS NULL
  `;
}
