import sql from "../config/db.js";

/**
 * Giriş denemelerini kaydeder — başarılı ve başarısız, IP ve tarayıcı
 * bilgisiyle.
 *
 * Kayıt hatası girişi ASLA engellemez: çağıran taraf `.catch` ile
 * yutmalı. Loglama girişten daha önemli olamaz.
 */
export const logLogin = (userId, email, { success, reason = null, ip = null, userAgent = null } = {}) =>
  sql`SELECT auth_log_login(${userId ?? null}, ${email}, ${success}, ${reason}, ${ip}, ${userAgent})`;
