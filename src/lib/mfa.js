import crypto from "crypto";
import sql from "../config/db.js";
import redisClient from "../config/redis.js";
import { grantUnlockToken } from "./admin-unlock-grant.js";
import { issueLoginChallenge, consumeLoginChallenge } from "./login-challenge.js";
import { windowSeconds } from "./account-reauth-window.js";
import { encrypt, decrypt } from "../config/crypto.js";
import {
  generateSecret,
  verifyCode,
  otpauthUri,
  generateRecoveryCodes,
  hashRecoveryCode,
} from "./totp.js";

/**
 * İki adımlı doğrulama.
 *
 * TOTP gizli anahtarı veritabanında ŞİFRELİ duruyor: düz saklansaydı
 * veritabanını okuyan biri istediği zaman geçerli kod üretebilirdi —
 * ikinci faktörün tüm anlamı kaybolurdu.
 */

const SECRET_CONTEXT = "user_mfa.totp_secret";

/** Giriş ile kod arasındaki ara adımın ömrü. */
const CHALLENGE_TTL_SECONDS = 300;

/** Yönetim alanı kilidinin ömrü — bu süre sonunda kod yeniden istenir. */
const UNLOCK_TTL_SECONDS = Number(process.env.ADMIN_UNLOCK_TTL_SECONDS || 30 * 60);

/**
 * Değişiklik onayının (reauth) ömrü — kilitten çok daha kısa.
 *
 * Kilit "az önce bu tarayıcıdan admin olduğunu kanıtladın" der ve 30
 * dakika sürer. Reauth ise "bu SATIRI SEN mi değiştiriyorsun" sorusunu
 * her hassas yazımda tazeler: şifre + TOTP birlikte istenir. Kilit tek
 * başına, çalınmış bir tarayıcı sekmesinde kalan oturuma karşı yetersiz —
 * fiyat değiştirmek ya da fatura iade etmek gibi geri dönüşü zor işlemler
 * ayrıca kanıt ister.
 */
const REAUTH_TTL_SECONDS = Number(process.env.ADMIN_REAUTH_TTL_SECONDS || 5 * 60);

/** Aynı kod iki kez kullanılamasın diye harcanan kodların izi. */
const usedKey = (userId, code) => `mfa:used:${userId}:${code}`;

const unlockKey = (userId) => `admin:unlock:${userId}`;
const reauthKey = (userId) => `admin:reauth:${userId}`;
const actionReauthKey = (userId) => `admin:reauth-action:${userId}`;
const accountReauthKey = (userId) => `account:reauth-action:${userId}`;
const accountReadReauthKey = (userId) => `account:reauth-read:${userId}`;
const accountWindowKey = (userId) => `account:reauth-window:${userId}`;
const attemptsKey = (userId) => `mfa:attempts:${userId}`;

const MAX_ATTEMPTS = 5;

export async function getState(userId) {
  const [row] = await sql`SELECT * FROM mfa_get(${userId})`;
  return {
    exists: Boolean(row),
    enabled: Boolean(row?.enabled_at),
    recoveryLeft: Array.isArray(row?.recovery_codes) ? row.recovery_codes.length : 0,
  };
}

/** Kurulum başlatır: anahtar üretir, kaydeder, QR adresini döner. */
export async function startEnrollment(userId, accountEmail) {
  const state = await getState(userId);
  if (state.enabled) {
    throw new MfaError("MFA_ALREADY_ENABLED", "İki adımlı doğrulama zaten etkin");
  }
  const secret = generateSecret();
  await sql`SELECT mfa_stage(${userId}, ${encrypt(secret, SECRET_CONTEXT)})`;

  return {
    secret,
    uri: otpauthUri({ secret, account: accountEmail }),
  };
}

export class MfaError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

async function loadSecret(userId) {
  const [row] = await sql`SELECT * FROM mfa_get(${userId})`;
  if (!row) throw new MfaError("MFA_NOT_SET", "İki adımlı doğrulama kurulmamış");
  return { secret: decrypt(row.totp_secret, SECRET_CONTEXT), row };
}

/** Kurulumu tamamlar; kurtarma kodlarını YALNIZCA burada, bir kez döndürür. */
export async function completeEnrollment(userId, code) {
  const { secret, row } = await loadSecret(userId);
  if (row.enabled_at) throw new MfaError("MFA_ALREADY_ENABLED", "Zaten etkin");
  if (!verifyCode(secret, code)) throw new MfaError("MFA_INVALID", "Kod doğrulanamadı");

  const codes = generateRecoveryCodes();
  // sql.json şart: düz JSON metni geçilirse postgres.js onu BİR KEZ DAHA
  // kodluyor ve sütunda dizi yerine dizi-metni duruyor; `?` operatörü de
  // hiçbir zaman eşleşmiyor.
  await sql`SELECT mfa_enable(${userId}, ${sql.json(codes.map(hashRecoveryCode))})`;

  return { recoveryCodes: codes };
}

export async function disable(userId) {
  // Yönetici hesabında veritabanı tetikleyicisi engelliyor; buradaki hata
  // ondan geliyor ve kullanıcıya anlamlı bir mesaja çevriliyor.
  try {
    await sql`SELECT mfa_disable(${userId})`;
  } catch (error) {
    if (String(error.message).includes("kapatılamaz")) {
      throw new MfaError("MFA_REQUIRED_FOR_ADMIN", "Yönetici hesabında kapatılamaz");
    }
    throw error;
  }
}

/**
 * Kodu doğrular. TOTP ya da kurtarma kodu kabul ediyor.
 *
 * İki koruma var:
 *   * Deneme sayacı — kaba kuvvetle altı haneli kod tahmin edilebilir.
 *   * Harcanmış kod izi — TOTP kodu 30 saniye geçerli; ağı dinleyip aynı
 *     kodu tekrar sunma (replay) denemesi engelleniyor.
 */
export async function verify(userId, code) {
  const attempts = await redisClient.incr(attemptsKey(userId));
  if (attempts === 1) await redisClient.expire(attemptsKey(userId), 900);
  if (attempts > MAX_ATTEMPTS) {
    throw new MfaError("MFA_TOO_MANY", "Çok fazla deneme yapıldı. 15 dakika sonra tekrar deneyin.");
  }

  const { secret } = await loadSecret(userId);
  const clean = String(code || "").replace(/\s/g, "");

  if (/^\d{6}$/.test(clean)) {
    if (await redisClient.get(usedKey(userId, clean))) {
      throw new MfaError("MFA_REPLAY", "Bu kod zaten kullanıldı, yenisini bekleyin");
    }
    if (verifyCode(secret, clean)) {
      // Kodun ömrü kadar tut: aynı pencerede ikinci kez geçmesin.
      await redisClient.set(usedKey(userId, clean), "1", { EX: 90 });
      await redisClient.del(attemptsKey(userId));
      await sql`SELECT mfa_touch(${userId})`;
      return { method: "TOTP" };
    }
  }

  // Kurtarma kodu — telefon kaybolduğunda tek yol, tek kullanımlık.
  const [{ mfa_consume_recovery: used }] = await sql`
    SELECT mfa_consume_recovery(${userId}, ${hashRecoveryCode(clean)})
  `;
  if (used) {
    await redisClient.del(attemptsKey(userId));
    return { method: "RECOVERY" };
  }

  throw new MfaError("MFA_INVALID", "Kod doğrulanamadı");
}

// ------------------------------------------- giriş sırasındaki ara adım ---

/**
 * Parola doğru ama ikinci faktör bekleniyor.
 *
 * Oturum HENÜZ AÇILMIYOR: erişim jetonu ikinci faktörden önce verilseydi
 * 2FA'nın hiçbir anlamı kalmazdı. Onun yerine kısa ömürlü, tek amaçlı bir
 * ara jeton veriliyor.
 */
export async function createChallenge(userId, credential) {
  return issueLoginChallenge("mfa:challenge", userId, credential, CHALLENGE_TTL_SECONDS);
}

export async function consumeChallenge(token) {
  const grant = await consumeLoginChallenge("mfa:challenge", token);
  if (!grant) throw new MfaError("CHALLENGE_INVALID", "Doğrulama isteği geçersiz ya da süresi doldu");
  return grant;
}

// ------------------------------------------------------- yönetim kilidi ---

/**
 * Yönetim alanı, geçerli bir oturumun ÜSTÜNE ayrıca kod istiyor.
 *
 * Sebebi: giriş sırasındaki doğrulama, jetonu çalınan bir yöneticiyi
 * korumaz. Kilit kısa ömürlü ve yalnızca yönetim uçlarında geçerli.
 */
export function grantUnlock(userId) {
  // Canlı kilit varsa jeton değişmez (iki sekmeli yönetici düşmesin); bkz. admin-unlock-grant.js.
  return grantUnlockToken(redisClient, unlockKey(userId), UNLOCK_TTL_SECONDS);
}

export async function checkUnlock(userId, token) {
  if (!token) return false;
  const stored = await redisClient.get(unlockKey(userId));
  if (!stored) return false;

  const a = Buffer.from(stored);
  const b = Buffer.from(String(token));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export const revokeUnlock = (userId) => redisClient.del(unlockKey(userId));

// ------------------------------------------------------ değişiklik onayı ---

/** Şifre + TOTP doğrulandıktan SONRA çağrılır — kendi başına doğrulama yapmaz. */
export async function grantReauth(userId) {
  const token = crypto.randomBytes(32).toString("base64url");
  await redisClient.set(reauthKey(userId), token, { EX: REAUTH_TTL_SECONDS });
  return { token, expiresInSeconds: REAUTH_TTL_SECONDS };
}

export async function checkReauth(userId, token) {
  if (!token) return false;
  const stored = await redisClient.get(reauthKey(userId));
  if (!stored) return false;

  const a = Buffer.from(stored);
  const b = Buffer.from(String(token));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const scopedGrantValue = (token, method, path, bodyHash) =>
  `${crypto.createHash("sha256").update(String(token)).digest("hex")}:${String(method).toUpperCase()}:${path}`
  + (bodyHash ? `:${bodyHash}` : "");

async function grantScopedReauth(key, method, path, credential, bodyHash) {
  const token = crypto.randomBytes(32).toString("base64url");
  const value = scopedGrantValue(token, method, path, bodyHash);
  await redisClient.set(key, credential ? `${value}:${credential}` : value, { EX: REAUTH_TTL_SECONDS });
  return { token, expiresInSeconds: REAUTH_TTL_SECONDS };
}

/**
 * Hassas yazımlar için hedef işleme bağlı, tek kullanımlık yönetici kanıtı.
 * Aynı jeton başka bir yol/hedefte kullanılamaz ve başarılı denetimde Redis
 * tarafından atomik olarak tüketilir.
 */
export const grantActionReauth = (userId, method, path, credential, bodyHash) =>
  grantScopedReauth(actionReauthKey(userId), method, path, credential, bodyHash);

/** Kullanıcının veritabanı sırrı/oturumu gibi hassas işlemleri için kanıt. */
export const grantAccountReauth = (userId, method, path) =>
  grantScopedReauth(accountReauthKey(userId), method, path);

/** Five-minute reusable grant for polling one deployment's sanitized logs. */
export const grantAccountReadReauth = (userId, method, path) =>
  grantScopedReauth(accountReadReauthKey(userId), method, path);

const CONSUME_SCOPED_GRANT = `
  local stored = redis.call('GET', KEYS[1])
  if stored == ARGV[1] or (stored and string.sub(stored, 1, #ARGV[1] + 1) == ARGV[1] .. ':') then
    redis.call('DEL', KEYS[1])
    return stored
  end
  return 0
`;

async function consumeScopedReauth(key, token, method, path, bodyHash) {
  if (!token) return false;
  const expected = scopedGrantValue(token, method, path, bodyHash);
  const stored = await redisClient.eval(CONSUME_SCOPED_GRANT, {
    keys: [key],
    arguments: [expected],
  });
  if (stored === expected) return true;
  const credential = typeof stored === "string" ? stored.slice(expected.length + 1) : "";
  return /^[a-f0-9]{64}$/.test(credential) ? credential : false;
}

export const consumeActionReauth = (userId, token, method, path, bodyHash) =>
  consumeScopedReauth(actionReauthKey(userId), token, method, path, bodyHash);

export const consumeAccountReauth = (userId, token, method, path) =>
  consumeScopedReauth(accountReauthKey(userId), token, method, path);

export async function checkAccountReadReauth(userId, token, method, path) {
  if (!token) return false;
  const stored = await redisClient.get(accountReadReauthKey(userId));
  if (!stored) return false;
  const expected = scopedGrantValue(token, method, path);
  const left = Buffer.from(stored);
  const right = Buffer.from(expected);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

/**
 * Kullanıcı başına tek, MUTLAK süreli pencere: yeni doğrulama değeri baştan yazar,
 * kullanım süreyi uzatmaz. Erişim jetonunun jti'sine bağlıdır (başka oturum/jeton
 * yenilemesi pencereyi kullanamaz).
 */
export async function grantAccountWindow(userId, jti) {
  if (!jti) return null;
  const seconds = windowSeconds();
  const expiresAt = Date.now() + seconds * 1000;
  await redisClient.set(accountWindowKey(userId), `${jti}:${expiresAt}`, { EX: seconds });
  return { expiresAt, expiresInSeconds: seconds };
}

export async function getAccountWindow(userId, jti) {
  if (!jti) return null;
  const stored = await redisClient.get(accountWindowKey(userId));
  if (!stored) return null;
  const at = stored.lastIndexOf(":");
  const expiresAt = Number(stored.slice(at + 1));
  const a = Buffer.from(stored.slice(0, at));
  const b = Buffer.from(String(jti));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b) || !(expiresAt > Date.now())) return null;
  return { expiresAt, expiresInSeconds: Math.ceil((expiresAt - Date.now()) / 1000) };
}

/** Çıkışta bütün geçici yönetim ve hesap onayları da düşer. node-redis del() yalnız ilk argümanı siler; anahtarlar dizi olarak verilir. */
export const revokeReauth = (userId) => redisClient.del([
  reauthKey(userId),
  actionReauthKey(userId),
  accountReauthKey(userId),
  accountReadReauthKey(userId),
  accountWindowKey(userId),
]);
