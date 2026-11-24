import { reserveAuthMail, recordAuthMailFailure } from "./auth-mail-guard.js";
import crypto from "crypto";
import bcrypt from "bcryptjs";
import sql from "../config/db.js";
import { issueLoginChallenge, inspectLoginChallenge, credentialProof } from "./login-challenge.js";
import { sendResetMail, sendPasswordChangedMail } from "./mailer.js";
import { MIN_LENGTH, minLengthForRole, minLengthForUser } from "./password-policy.js";
import { revokeAllAccessTokensForUser } from "./access-token-revocation.js";
import { revokeUnlock, revokeReauth } from "./mfa.js";
import { revokeAllAgentCredentials } from "./agent-credentials-revocation.js";
import { internalMode } from "./internal-mode.js";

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

/** Parola olayı, refresh ve access dahil bütün mevcut yetkileri keser. */
async function revokePasswordSessions(userId) {
  const [{ auth_refresh_revoke_user: revoked }] = await sql`
    SELECT auth_refresh_revoke_user(${userId})
  `;
  await Promise.all([
    revokeAllAccessTokensForUser(userId),
    revokeUnlock(userId),
    revokeReauth(userId),
    // Ajan erişim anahtarları (dvp_) ve OAuth bağlantıları (dvo_) da parola olayında düşer.
    revokeAllAgentCredentials(userId),
  ]);
  return Number(revoked ?? 0);
}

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

  // Doğrulanmamış (PENDING_VERIFICATION) hesap da bağlantı alır: bağlantı posta sahipliğini
  // kanıtlar, completeReset parolayı yazarken hesabı da doğrular (kodu kaçıran kullanıcı çıkmazda kalmasın).
  // Askıya alınmış/silinmiş/yasaklı hesaplara hiçbir şey gitmez.
  const pending = user.status === "PENDING_VERIFICATION";
  if (!pending && (user.email_verified !== true || user.status !== "ACTIVE")) {
    return { sent: false, reason: "INACTIVE" };
  }

  const gate = await reserveAuthMail(user.email, ip);
  if (!gate.allowed) return { sent: false, reason: gate.reason };

  // Yeni istek eskileri geçersiz kılar: postasına erişen biri eski
  // bağlantıyı saklayıp sonra kullanamasın.
  await sql`SELECT auth_reset_invalidate(${user.id})`;

  const token = crypto.randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + TTL_SECONDS * 1000);

  await sql`
    SELECT auth_reset_create(${user.id}, ${hashToken(token)}, ${expiresAt}, ${ip ?? null})
  `;

  const link = `${PANEL_URL}/reset-password?token=${encodeURIComponent(token)}`;
  try { await sendResetMail({ to: user.email, link, expiresInSeconds: TTL_SECONDS, lang, theme }); }
  catch (error) { await recordAuthMailFailure(user.email,error); throw error; }

  return { sent: true };
}

export class ResetError extends Error {
  constructor(code, message, extra) {
    super(message);
    this.code = code;
    Object.assign(this, extra ?? {});
  }
}

/** Politikaya uymuyorsa, gereken uzunluğu da taşıyan bir hata fırlatır. */
function assertLength(password, min) {
  if (typeof password !== "string" || password.length < min) {
    throw new ResetError("PASSWORD_TOO_SHORT", `Şifre en az ${min} karakter olmalı`, {
      minLength: min,
    });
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
  const tokenHash = hashToken(String(token || ""));

  // Uzunluk sınırı role bağlı, rolü öğrenmek için jetona bakmak gerekiyor.
  // auth_reset_peek harcamıyor: kısa şifre yüzünden bağlantı yanmasın.
  const [owner] = await sql`SELECT * FROM auth_reset_peek(${tokenHash})`;
  assertLength(newPassword, owner ? minLengthForRole(owner.role) : MIN_LENGTH);

  const [claimed] = await sql`SELECT * FROM auth_reset_claim(${tokenHash})`;
  if (!claimed) {
    throw new ResetError("RESET_INVALID", "Bağlantı geçersiz ya da süresi dolmuş");
  }

  await sql`SELECT auth_set_password(${claimed.user_id}, ${await bcrypt.hash(newPassword, 10)})`;
  // Bağlantı posta kutusuna erişimi kanıtladı: bekleyen hesap burada doğrulanır
  // (yalnızca PENDING_VERIFICATION satırını etkiler; ACTIVE hesapta etkisizdir).
  await sql`SELECT auth_mark_verified(${claimed.user_id})`;

  const revoked = await revokePasswordSessions(claimed.user_id);
  console.log(`[auth] şifre sıfırlandı (${claimed.email}); ${revoked} oturum düşürüldü`);

  return { email: claimed.email };
}

// ------------------------------------------------------- şifre politikası ---

/**
 * Şifrenin ne kadar süre geçerli sayılacağı.
 *
 * Not: düzenli şifre değiştirme zorunluluğu güncel rehberlerde (NIST
 * SP 800-63B, NCSC) ÖNERİLMİYOR — kullanıcıları "Parola1 → Parola2" gibi
 * tahmin edilebilir varyasyonlara itiyor. Ürün kararı olarak açık; kullanıcı
 * ayarlardan kapatabiliyor.
 */
export const PASSWORD_MAX_AGE_DAYS = Math.max(30, Math.min(120, Number(process.env.PASSWORD_MAX_AGE_DAYS || 30)));

/**
 * Sert taban: kullanıcı süre dolumunu kapatsa bile bu süreyi aşamıyor.
 *
 * İki katmanın sebebi: 30 gün gibi sık aralık kullanıcıyı yorar ve
 * kapatmaya iter; kapatma seçeneği hiç olmasa da bu sefer şifreyi bir
 * yere yazar. Kapatılabilir bir yumuşak kural + kapatılamayan uzun bir
 * taban, ikisinin de en kötü yanını almadan işe yarıyor.
 */
export const PASSWORD_HARD_MAX_AGE_DAYS = Math.max(
  PASSWORD_MAX_AGE_DAYS,
  Math.min(120, Number(process.env.PASSWORD_HARD_MAX_AGE_DAYS || 120)),
);

/** Süre dolmadan önce kullanıcıyı uyarmaya başladığımız gün sayısı. */
const WARN_BEFORE_DAYS = 5;

export async function passwordPolicy(userId) {
  const [row] = await sql`SELECT * FROM auth_password_state(${userId})`;
  if (!row) return { expired: false, mustChange: false, daysLeft: null, enabled: false };

  if (row.must_change_password) {
    return { expired: true, mustChange: true, daysLeft: 0, enabled: row.password_expiry_enabled };
  }

  // Internal'nın iç kullanım kurulumu için periyodik parola yenileme yoktur.
  // Yönetici tarafından atanmış geçici parola ise yukarıdaki zorunlu değişim
  // akışından geçmeye devam eder.
  if (internalMode()) {
    return { expired: false, mustChange: false, daysLeft: null, enabled: false, permanent: true };
  }

  const changedAt = row.password_changed_at ? new Date(row.password_changed_at) : new Date();
  const ageDays = (Date.now() - changedAt.getTime()) / 86_400_000;

  // Kapatılamayan taban her durumda geçerli.
  const hardDaysLeft = Math.ceil(PASSWORD_HARD_MAX_AGE_DAYS - ageDays);

  if (!row.password_expiry_enabled) {
    return {
      expired: hardDaysLeft <= 0,
      mustChange: false,
      daysLeft: hardDaysLeft <= WARN_BEFORE_DAYS ? Math.max(0, hardDaysLeft) : null,
      enabled: false,
      // Panel "kapattın ama şu tarihte yine istenecek" diyebilsin.
      hardDaysLeft,
    };
  }

  const selectedDays = Math.min(
    Math.max(PASSWORD_MAX_AGE_DAYS, Number(row.password_expiry_days) || PASSWORD_MAX_AGE_DAYS),
    PASSWORD_HARD_MAX_AGE_DAYS,
  );
  const daysLeft = Math.min(Math.ceil(selectedDays - ageDays), hardDaysLeft);

  return {
    expired: daysLeft <= 0,
    mustChange: false,
    // Panel yalnızca son günlerde uyarı gösterecek; her girişte hatırlatmak
    // bilgi değil gürültü olurdu.
    daysLeft: daysLeft <= WARN_BEFORE_DAYS ? Math.max(0, daysLeft) : null,
    enabled: true,
    hardDaysLeft,
    selectedDays,
  };
}

export const setExpiryPolicy = (userId, enabled, days = PASSWORD_MAX_AGE_DAYS) => {
  if (internalMode()) return Promise.resolve();
  const selectedDays = Math.min(
    Math.max(PASSWORD_MAX_AGE_DAYS, Number(days) || PASSWORD_MAX_AGE_DAYS),
    PASSWORD_HARD_MAX_AGE_DAYS,
  );
  return sql`SELECT auth_set_expiry_policy(${userId}, ${Boolean(enabled)}, ${selectedDays})`;
};

/**
 * Oturum içinden şifre değiştirme.
 *
 * Mevcut şifre isteniyor: açık bırakılmış bir oturumu ele geçiren birinin
 * şifreyi değiştirip hesabı tamamen devralmasını engelliyor.
 */
/**
 * Giriş sırasında şifre değiştirmek zorunda kalan kullanıcı için ara jeton.
 * Oturum HENÜZ açılmıyor: parola değişmeden erişim vermenin anlamı yok.
 */
const CHANGE_TTL_SECONDS = 600;

export async function createChangeChallenge(userId, credential) {
  return issueLoginChallenge("pwchange", userId, credential, CHANGE_TTL_SECONDS);
}

export async function consumeChangeChallenge(token) {
  const grant = await inspectLoginChallenge("pwchange", token);
  if (!grant) throw new ResetError("CHALLENGE_INVALID", "Süre doldu, tekrar giriş yapın");
  return grant;
}

/** Zorunlu değişiklikte mevcut şifre sorulmuyor; kullanıcı zaten doğruladı. */
export async function forceSetPassword(userId, newPassword, credential) {
  assertLength(newPassword, await minLengthForUser(userId));

  const [{ auth_password_hash: hash }] = await sql`SELECT auth_password_hash(${userId})`;
  if (hash && await bcrypt.compare(newPassword, hash)) {
    throw new ResetError("PASSWORD_SAME", "Yeni şifre eskisiyle aynı olamaz");
  }

  const [{ changed }] = await sql`
    SELECT auth_set_password_if_current(${userId}, ${await bcrypt.hash(newPassword, 10)}, ${credential}) AS changed
  `;
  if (!changed) throw new ResetError("CHALLENGE_INVALID", "Süre doldu, tekrar giriş yapın");
  await revokePasswordSessions(userId);
}

/** Yalnızca doğrulama — şifreyi değiştirmez. Reauth gibi "kanıtla" akışları için. */
export async function verifyCurrentPassword(userId, password) {
  return Boolean(await verifyCurrentCredential(userId, password));
}

export async function verifyCurrentCredential(userId, password) {
  const [{ auth_password_hash: hash }] = await sql`SELECT auth_password_hash(${userId})`;
  return hash && await bcrypt.compare(String(password || ""), hash) ? credentialProof(hash) : null;
}

export async function changePassword(userId, currentPassword, newPassword) {
  assertLength(newPassword, await minLengthForUser(userId));

  const [{ auth_password_hash: hash }] = await sql`SELECT auth_password_hash(${userId})`;
  if (!hash || !await bcrypt.compare(String(currentPassword || ""), hash)) {
    throw new ResetError("CURRENT_PASSWORD_WRONG", "Mevcut şifre hatalı");
  }

  if (await bcrypt.compare(newPassword, hash)) {
    throw new ResetError("PASSWORD_SAME", "Yeni şifre eskisiyle aynı olamaz");
  }

  await sql`SELECT auth_set_password(${userId}, ${await bcrypt.hash(newPassword, 10)})`;

  // Diğer cihazlardaki oturumlar düşsün: şifre değiştirmenin yaygın sebebi
  // "başkası girmiş olabilir" endişesi.
  await revokePasswordSessions(userId);

  const [user] = await sql`SELECT * FROM auth_find_by_id(${userId})`;
  if (user) {
    await sendPasswordChangedMail({ to: user.email }).catch((error) => {
      console.warn(`[mail] şifre bildirimi gönderilemedi: ${error.message}`);
    });
  }

  return { changed: true };
}

/**
 * Yönetici tarafından geçici şifre.
 *
 * Düz metin şifreyi e-postayla yollamak ideal değil — posta kutusunda
 * kalıcı olarak durur. Bu yüzden şifre YALNIZCA yöneticiye bir kez
 * gösteriliyor, kullanıcıya "şifren sıfırlandı" bildirimi gidiyor ve ilk
 * girişte değiştirmesi zorunlu.
 */
export async function assignTempPassword(userId) {
  // Geçici şifre de politikayı geçmeli: yönetici hesabına 12 karakterlik
  // bir dize atayıp ardından "en az 16" demek kendi kuralımızla çelişirdi.
  const min = await minLengthForUser(userId);
  const temp = crypto.randomBytes(Math.ceil((min + 8) * 3 / 4)).toString("base64url");
  await sql`SELECT auth_set_temp_password(${userId}, ${await bcrypt.hash(temp, 10)})`;

  // Eski oturumlar da düşsün: sıfırlamanın amacı erişimi kesmek.
  await revokePasswordSessions(userId);

  const [user] = await sql`SELECT * FROM auth_find_by_id(${userId})`;
  if (user) {
    await sendPasswordChangedMail({ to: user.email, byAdmin: true }).catch((error) => {
      console.warn(`[mail] sıfırlama bildirimi gönderilemedi: ${error.message}`);
    });
  }

  return { tempPassword: temp, email: user?.email };
}
