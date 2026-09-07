import sql from "../config/db.js";

/**
 * Rol bazlı asgari şifre uzunluğu.
 *
 * Yönetici hesabı tek bir kişide ve arkasında bütün müşteri verisi var;
 * ele geçirilmesinin bedeli sıradan bir hesapla kıyaslanamaz. Bu yüzden
 * ona ayrı ve belirgin biçimde daha uzun bir alt sınır uyguluyoruz.
 *
 * Uzunluk tek başına karmaşıklık kuralı (büyük harf, rakam, sembol)
 * dayatmaktan daha etkili: NIST SP 800-63B de aynı yönde, kullanıcıyı
 * tahmin edilebilir kalıplara (Sifre1! gibi) itmediği için.
 */
export const MIN_LENGTH = Number(process.env.PASSWORD_MIN_LENGTH || 8);
export const ADMIN_MIN_LENGTH = Number(process.env.ADMIN_PASSWORD_MIN_LENGTH || 16);

export const minLengthForRole = (role) => (role === "admin" ? ADMIN_MIN_LENGTH : MIN_LENGTH);

/** Kullanıcının rolünü okuyup asgari uzunluğu döner. */
export async function minLengthForUser(userId) {
  const [row] = await sql`SELECT auth_user_role(${userId})`;
  return minLengthForRole(row?.auth_user_role);
}

export class PasswordPolicyError extends Error {
  constructor(min) {
    super(`Şifre en az ${min} karakter olmalı`);
    this.code = "PASSWORD_TOO_SHORT";
    this.minLength = min;
  }
}

/** Politikaya uymuyorsa fırlatır; uyuyorsa sessizce geçer. */
export function assertPassword(password, min = MIN_LENGTH) {
  if (typeof password !== "string" || password.length < min) {
    throw new PasswordPolicyError(min);
  }
}
