/**
 * Admin hesabı müşteri panelinde hassas bir işlemi şifre + TOTP ile
 * onayladığında, aynı doğrulama 30 dakikalık yönetim kilidini de açar.
 *
 * Eskiden önce /account/reauth (şifre + TOTP), ardından /admin/unlock (yeni
 * TOTP) gerekiyordu. TOTP kodları tek kullanımlık olduğu için yönetici her
 * adımda yeni kodu bekliyordu. /admin/unlock yalnız TOTP ister; bu yol şifre
 * + TOTP'yi birlikte istediği için daha zayıf bir kapı açmaz.
 *
 * Kilit yalnız istemci açıkça isterse (`requested`) verilir. Denetim kaydı
 * yazılamazsa kilit geri kapatılır: kayıtsız yönetici kilidi bırakılmaz.
 *
 * deps: { roleOf(userId), internalMode(), grantUnlock(userId), revokeUnlock(userId), audit(), logger? }
 */
export async function unlockAfterAccountReauth(userId, { mfaVerified, requested }, deps) {
  if (!requested || !mfaVerified || deps.internalMode()) return null;
  if (await deps.roleOf(userId) !== "admin") return null;
  const logger = deps.logger ?? console;
  let grant;
  try {
    grant = await deps.grantUnlock(userId);
  } catch (error) {
    // İşlem onayı geçerli kalır; yönetici gerekirse kilidi ayrıca açabilir.
    logger.error(`[auth] reauth sonrası yönetim kilidi açılamadı: ${error?.message ?? error}`);
    return null;
  }
  try {
    await deps.audit();
  } catch (error) {
    logger.error(`[auth] yönetim kilidi denetim kaydı yazılamadı, kilit geri alınıyor: ${error?.message ?? error}`);
    await deps.revokeUnlock(userId).catch((revokeError) =>
      logger.error(`[auth] yönetim kilidi geri alınamadı: ${revokeError?.message ?? revokeError}`));
    return null;
  }
  return { token: grant.token, expiresInSeconds: grant.expiresInSeconds };
}
