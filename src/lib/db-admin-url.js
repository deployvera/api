const trimBase = (value) => String(value ?? "").trim().replace(/\/+$/, "");

/**
 * Veritabanı yönetim aracının tarayıcıya verilecek taban adresi.
 * Varsayılan: araca özel değişken, yoksa ADMINER_URL (genel, https).
 * ADMINER_INTERNAL_URL tanımlıysa ve istek düz http panelinden geliyorsa (yalnız şirket içi LAN kurulumu),
 * tüm araçlar için o iç adres kullanılır. Genel https panelinden gelen istek asla iç adrese yönlenmez.
 */
export function databaseAdminBase(req, specificEnvName = "", env = process.env) {
  const internal = trimBase(env.ADMINER_INTERNAL_URL);
  const origin = String(req?.headers?.origin ?? "");
  if (internal && /^http:\/\//i.test(origin)) return internal;
  const specific = specificEnvName ? trimBase(env[specificEnvName]) : "";
  return specific || trimBase(env.ADMINER_URL);
}
