/**
 * Yönetici hata e-postası politikası: yalnızca sunucu/sağlayıcı arızaları (5xx)
 * bildirilir. Tüm 4xx yanıtlar (kimlik doğrulama, doğrulama, yetki, kilit/yeniden
 * kimlik doğrulama, onay bekleme, kota, çakışma, hız sınırı) beklenen sonuçtur ve
 * yöneticiye e-posta üretmez. Şu an özel izin listesi yoktur; GitHub uygulaması
 * yapılandırma eksikliği (GITHUB_NOT_CONFIGURED) 503 döndüğü için zaten 5xx kuralına girer.
 */
export const ADMIN_MAIL_4XX_ALLOWLIST = Object.freeze([]);

/**
 * 5xx dönse bile yöneticiye e-posta ÜRETMEYEN kodlar: beklenen/işlevsel durumlar ya da
 * dışarıdan tetiklenebilen gürültü. Sonek kalıbıyla (ör. *_INVALID) eleme yapılmaz: PADDLE_ENV_INVALID
 * gibi gerçek yapılandırma arızaları 503 ile döner ve yöneticiye ulaşmalıdır.
 * Bu kodlar yine de istek günlüğünde ve yanıt gövdesinde görünür.
 */
export const ADMIN_MAIL_SUPPRESSED_CODES = Object.freeze([
  // Virüs tarayıcısı ulaşılamıyor: ek yükleme isteği kullanıcı eylemidir, tek tek e-posta üretmez (sağlık izlemesinden izlenir).
  "ATTACHMENT_SCANNER_UNAVAILABLE",
]);

export function shouldMailAdmin(status, code) {
  if (typeof code !== "string" || !code) return false;
  if (ADMIN_MAIL_SUPPRESSED_CODES.includes(code)) return false;
  const numeric = Number(status);
  if (!Number.isFinite(numeric)) return false;
  if (numeric >= 500) return true;
  return numeric >= 400 && ADMIN_MAIL_4XX_ALLOWLIST.includes(code);
}
