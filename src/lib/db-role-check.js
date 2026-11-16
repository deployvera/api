/**
 * Açılış güvenlik denetimi: uygulama veritabanı rolü RLS'e tabi mi?
 * Süper kullanıcı ya da BYPASSRLS rolü bütün kiracı izolasyonunu sessizce devre dışı bırakır.
 * Üretim yapılandırması doğrulanmadığı için sunucu BAŞLATMAYI REDDETMEZ; yalnız KRİTİK günlük
 * yazar ve (varsa) yöneticiye uyarı gönderir. -> { ok, bypassesRls, role }
 */
export async function checkDbRoleSubjectToRls({ query, log = console.error, alert } = {}) {
  try {
    const [row] = await query();
    const bypassesRls = row?.bypasses_rls === true;
    if (bypassesRls) {
      log("[CRITICAL][security] Veritabanı rolü süper kullanıcı veya BYPASSRLS: RLS kiracı izolasyonu UYGULANMIYOR. Uygulama rolünü hosting_app (RLS'e tabi) olarak yapılandırın.");
      try { await alert?.(); } catch (error) { log(`[security] RLS uyarısı yöneticiye iletilemedi: ${error.message}`); }
    }
    return { ok: !bypassesRls, bypassesRls, role: row?.role ?? null };
  } catch (error) {
    log(`[security] RLS rol denetimi yapılamadı: ${error.message}`);
    return { ok: false, bypassesRls: null, role: null };
  }
}
export const RLS_ROLE_QUERY_TEXT = "SELECT (rolsuper OR rolbypassrls) AS bypasses_rls, rolname AS role FROM pg_roles WHERE rolname = current_user";
