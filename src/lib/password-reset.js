import crypto from "crypto";
import bcrypt from "bcryptjs";
import sql from "../config/db.js";

/**
 * Şifre sıfırlama.
 *
 * Refresh token'larla aynı kurgu: ham jeton yalnızca e-postadaki
 * bağlantıda yaşıyor, veritabanında SHA-256 özeti duruyor. 32 rastgele
 * bayt olduğu için düz özet yeterli — parolaların aksine tahmin
 * edilebilir bir arama uzayı yok.
 */

const TTL_SECONDS = Number(process.env.PASSWORD_RESET_TTL_SECONDS || 60 * 60);

/** Bağlantının işaret edeceği panel adresi. */
const PANEL_URL = (process.env.PANEL_URL || process.env.CORS_ORIGIN || "http://localhost:5173")
  .replace(/\/+$/, "");

const hashToken = (token) => crypto.createHash("sha256").update(token).digest("hex");

/**
 * Sıfırlama isteği başlatır.
 *
 * Çağıran taraf sonuca bakmadan HER ZAMAN aynı yanıtı vermeli: "adres
 * kayıtlıysa e-posta gönderildi". Aksi halde bu uç nokta, hangi
 * e-postaların sistemde kayıtlı olduğunu öğrenmek için kullanılabilir.
 */
export async function requestReset(email, { ip, lang, theme } = {}) {
  const [user] = await sql`SELECT * FROM auth_find_by_email(${email})`;
  if (!user) return { sent: false, reason: "NO_USER" };

    return { sent: false, reason: "INACTIVE" };
  }

  // Yeni istek eskileri geçersiz kılar: postasına erişen biri eski
  // bağlantıyı saklayıp sonra kullanamasın.
  await sql`SELECT auth_reset_invalidate(${user.id})`;

  const token = crypto.randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + TTL_SECONDS * 1000);

  await sql`
    SELECT auth_reset_create(${user.id}, ${hashToken(token)}, ${expiresAt}, ${ip ?? null})
  `;

  const link = `${PANEL_URL}/reset-password?token=${encodeURIComponent(token)}`;

  return { sent: true };
}

export class ResetError extends Error {
    super(message);
    this.code = code;
  }
}

/**
 * Jetonu harcayıp yeni parolayı yazar.
 *
 * Parola değişince kullanıcının bütün oturumları düşüyor. Sıfırlamanın
 * asıl sebebi çoğu zaman "hesabıma başkası girdi"; oturumları açık
 * bırakmak saldırganın erişimini olduğu gibi sürdürmesi olurdu.
 */
export async function completeReset(token, newPassword) {

  if (!claimed) {
    throw new ResetError("RESET_INVALID", "Bağlantı geçersiz ya da süresi dolmuş");
  }


  console.log(`[auth] şifre sıfırlandı (${claimed.email}); ${revoked} oturum düşürüldü`);

  return { email: claimed.email };
}
