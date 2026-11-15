/**
 * Yönetici hata e-postası politikası: yalnızca sunucu/sağlayıcı arızaları (5xx)
 * bildirilir. Tüm 4xx yanıtlar (kimlik doğrulama, doğrulama, yetki, kilit/yeniden
 * kimlik doğrulama, onay bekleme, kota, çakışma, hız sınırı) beklenen sonuçtur ve
 * yöneticiye e-posta üretmez. Şu an özel izin listesi yoktur; GitHub uygulaması
 * yapılandırma eksikliği (GITHUB_NOT_CONFIGURED) 503 döndüğü için zaten 5xx kuralına girer.
 */
export const ADMIN_MAIL_4XX_ALLOWLIST = Object.freeze([]);

export function shouldMailAdmin(status, code) {
  if (typeof code !== "string" || !code) return false;
  const numeric = Number(status);
  if (!Number.isFinite(numeric)) return false;
  if (numeric >= 500) return true;
  return numeric >= 400 && ADMIN_MAIL_4XX_ALLOWLIST.includes(code);
}
