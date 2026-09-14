/**
 * PostgreSQL taşıma şifrelemesi için tek yorumlayıcı.
 *
 * `verify-full`, CA ile sunucu kimliğini de doğrular. Sadece `require`
 * şifreleme sağlar ancak self-signed/yanlış sertifikalı bir hedefi kabul
 * edebilir; geçiş dönemi dışında kullanılmamalıdır. Production'da çevre
 * değişkeni unutulursa güvenli varsayılan verify-full'dür.
 */
export function databaseSslOptions(env = process.env) {
  const mode = String(env.DB_SSL ?? (env.NODE_ENV === "production" ? "verify-full" : "disable"))
    .trim()
    .toLowerCase();

  if (["false", "0", "disable", "disabled", "off"].includes(mode)) return false;
  if (["true", "1", "require"].includes(mode)) return { rejectUnauthorized: false };

  if (["verify-full", "verify-ca"].includes(mode)) {
    const ca = String(env.DB_SSL_CA || "").replace(/\\n/g, "\n");
    if (!ca) {
      throw new Error("DB_SSL=verify-full için DB_SSL_CA zorunludur");
    }
    return { rejectUnauthorized: true, ca };
  }

  throw new Error("DB_SSL disable, require veya verify-full olmalı");
}
