import crypto from "crypto";

/**
 * TOTP — zaman tabanlı tek kullanımlık şifre (RFC 6238).
 *
 * Neden e-posta kodu yerine bu: şifre sıfırlama zaten e-postaya gidiyor.
 * Yönetici girişini de e-posta koduna bağlarsak, posta kutusunu ele
 * geçiren biri hem parolayı sıfırlar hem yönetici doğrulamasını geçer —
 * yani ikinci faktör diye eklediğimiz şey birincisiyle aynı faktör olur.
 * TOTP bağımsız: kod telefondaki uygulamada, çevrimdışı üretiliyor,
 * ağdan hiç geçmiyor.
 *
 * Kitaplık kullanmadık; algoritma HMAC üzerine kurulu ve yirmi satır.
 */

const DIGITS = 6;
const PERIOD_SECONDS = 30;

/** Base32 (RFC 4648) — authenticator uygulamalarının beklediği biçim. */
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function generateSecret(bytes = 20) {
  const buffer = crypto.randomBytes(bytes);
  let bits = 0;
  let value = 0;
  let output = "";

  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) output += ALPHABET[(value << (5 - bits)) & 31];

  return output;
}

function base32Decode(input) {
  const clean = String(input).toUpperCase().replace(/=+$/, "").replace(/\s/g, "");
  let bits = 0;
  let value = 0;
  const bytes = [];

  for (const char of clean) {
    const index = ALPHABET.indexOf(char);
    if (index === -1) throw new Error("geçersiz base32 karakteri");
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }

  return Buffer.from(bytes);
}

/** Belirli bir zaman adımı için kodu üretir. */
function codeAt(secret, counter) {
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64BE(BigInt(counter));

  const digest = crypto.createHmac("sha1", base32Decode(secret)).update(buffer).digest();
  // RFC 4226 dinamik kırpma.
  const offset = digest[digest.length - 1] & 0x0f;
  const binary =
    ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff);

  return String(binary % 10 ** DIGITS).padStart(DIGITS, "0");
}

/**
 * Kodu doğrular.
 *
 * `window` komşu zaman adımlarına tolerans: telefonun saati birkaç saniye
 * kaymışsa kod reddedilmesin. 1 adım = ±30 saniye; daha geniş tutmak
 * kodun ömrünü gereksiz uzatır.
 */
export function verifyCode(secret, code, { window = 1 } = {}) {
  const given = String(code || "").replace(/\s/g, "");
  if (!/^\d{6}$/.test(given)) return false;

  const counter = Math.floor(Date.now() / 1000 / PERIOD_SECONDS);

  for (let drift = -window; drift <= window; drift += 1) {
    const expected = codeAt(secret, counter + drift);
    // Sabit süreli karşılaştırma: kod tahmininde zamanlama sızıntısı olmasın.
    const a = Buffer.from(expected);
    const b = Buffer.from(given);
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) return true;
  }

  return false;
}

/** Authenticator uygulamasının okuduğu kurulum adresi (QR olarak gösterilir). */
export function otpauthUri({ secret, account, issuer = "DeployVera" }) {
  const label = encodeURIComponent(`${issuer}:${account}`);
  const params = new URLSearchParams({
    secret,
    issuer,
    algorithm: "SHA1",
    digits: String(DIGITS),
    period: String(PERIOD_SECONDS),
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}

/**
 * Kurtarma kodları: telefon kaybolursa hesaba erişimin tek yolu.
 * Tek kullanımlık ve veritabanında özetleriyle duruyor.
 */
export function generateRecoveryCodes(count = 8) {
  return Array.from({ length: count }, () =>
    crypto.randomBytes(5).toString("hex").match(/.{1,5}/g).join("-"),
  );
}

export const hashRecoveryCode = (code) =>
  crypto.createHash("sha256").update(String(code).replace(/-/g, "").toLowerCase()).digest("hex");
