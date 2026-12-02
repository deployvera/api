/**
 * E-posta dili: tek doğruluk kaynağı.
 * Desteklenen diller tr/en/de/fr/zh; bilinmeyen/boş dil her zaman `en`'e düşer
 * (hiçbir şablon sessizce Türkçe ya da Çinceye düşmez).
 */
export const MAIL_LANGS = ["tr", "en", "de", "fr", "zh"];
export const MAIL_FALLBACK_LANG = "en";

/** Örnek Workspace (INTERNAL_MODE) kullanıcıları Türkçe konuşur: dil yoksa varsayılan `tr`, diğer kurulumlarda `en`. */
export const defaultMailLang = () => (process.env.INTERNAL_MODE === "true" ? "tr" : MAIL_FALLBACK_LANG);

export function normalizeMailLang(lang) {
  const code = String(lang ?? "").trim().toLowerCase().split(/[-_]/)[0];
  return MAIL_LANGS.includes(code) ? code : defaultMailLang();
}

/**
 * İstekte dil gelmediyse (arka plan işleri, yönetici işlemleri, şifre değişikliği…)
 * alıcının kayıtlı tercihini (users.preferred_language) kullanır; yoksa `en`.
 * Veritabanı yalnızca gerektiğinde, tembel olarak yüklenir.
 */
export async function recipientMailLang(to, lang) {
  if (lang && MAIL_LANGS.includes(normalizeMailLang(lang)) && String(lang).trim()) return normalizeMailLang(lang);
  try {
    const { default: sql } = await import("../config/db.js");
    const [row] = await sql`SELECT preferred_language FROM users WHERE lower(email::text) = lower(${String(to || "")}) LIMIT 1`;
    return normalizeMailLang(row?.preferred_language);
  } catch {
    return defaultMailLang();
  }
}
