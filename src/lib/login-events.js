import sql from "../config/db.js";
import { withUser } from "./db-context.js";

/**
 * Giriş denemelerini kaydeder — başarılı ve başarısız, IP ve tarayıcı
 * bilgisiyle.
 *
 * Kayıt hatası girişi ASLA engellemez: çağıran taraf `.catch` ile
 * yutmalı. Loglama girişten daha önemli olamaz.
 */
export const logLogin = (userId, email, { success, reason = null, ip = null, userAgent = null } = {}) =>
  sql`SELECT auth_log_login(${userId ?? null}, ${email}, ${success}, ${reason}, ${ip}, ${userAgent})`;

/** Kullanıcı yalnız kendi giriş geçmişini RLS üzerinden okuyabilir. */
export const listLoginEvents = (userId, limit = 25) =>
  withUser(userId, (tx) => tx`
    SELECT id, success, reason, ip, user_agent, created_at
    FROM login_events
    ORDER BY created_at DESC
    LIMIT ${Math.min(Math.max(Number(limit) || 25, 1), 100)}
  `);
