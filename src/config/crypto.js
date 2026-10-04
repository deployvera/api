import crypto from "crypto";
import dotenv from "dotenv";

dotenv.config();

/**
 * Geri döndürülebilir alan şifrelemesi (AES-256-GCM).
 *
 * TC kimlik numarası, telefon ve adres gibi veriler bize lazım olduğunda
 * okunabilir olmalı — bu yüzden parola gibi tek yönlü hash'lenemezler.
 * Bunları veritabanına şifreli yazıyoruz; anahtar yalnızca uygulamada.
 * Veritabanı yedeği ya da bir SQL sızıntısı tek başına bu alanları açmaz.
 *
 * Şifreli sütunda arama yapılamaz (aynı değer her seferinde farklı şifre
 * üretir — IV rastgele). Bu yüzden aranması gereken alanlar için ayrıca
 * "kör indeks" tutuyoruz: değerin HMAC'i. Eşitlik sorgusu ve tekillik
 * kısıtı bu sütun üzerinden çalışır.
 */

const ALGORITHM = "aes-256-gcm";
const VERSION = "v1";
const IV_BYTES = 12; // GCM için önerilen uzunluk

/** Ana anahtar: 32 bayt, hex olarak 64 karakter. */
function loadMasterKey() {
  const raw = process.env.ENCRYPTION_KEY;

  if (!raw) {
    throw new Error(
      "ENCRYPTION_KEY tanımlı değil. Yeni anahtar üretmek için:\n" +
        "  node -e \"console.log(require('crypto').randomBytes(32).toString('hex'))\"\n" +
        "Anahtarı kaybederseniz şifreli alanlar bir daha açılamaz.",
    );
  }

  if (!/^[0-9a-fA-F]{64}$/.test(raw.trim())) {
    throw new Error("ENCRYPTION_KEY 64 karakterlik hex olmalı (32 bayt).");
  }

  return Buffer.from(raw.trim(), "hex");
}

/**
 * Tek ana anahtardan iki ayrı amaç anahtarı türetiyoruz (HKDF). Şifreleme
 * anahtarıyla indeks anahtarının aynı olmaması, birinin sızmasının
 * diğerini açmamasını sağlar.
 */
const MASTER_KEY = loadMasterKey();
const DATA_KEY = Buffer.from(
  crypto.hkdfSync("sha256", MASTER_KEY, Buffer.alloc(0), "hosting-panel:field-encryption:v1", 32),
);
const INDEX_KEY = Buffer.from(
  crypto.hkdfSync("sha256", MASTER_KEY, Buffer.alloc(0), "hosting-panel:blind-index:v1", 32),
);

/**
 * Değeri şifreler. `context` sütun adıdır ve ek kimlik doğrulama verisi
 * (AAD) olarak bağlanır: telefon şifresini alıp TC sütununa taşıyan biri
 * çözemez, çünkü çözme sırasında aynı context beklenir.
 *
 * @returns {string|null} "v1:iv:tag:ciphertext" (base64) ya da boş girdide null
 */
export function encrypt(value, context) {
  if (value === null || value === undefined || value === "") return null;
  if (!context) throw new Error("encrypt() context (sütun adı) ister");

  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv(ALGORITHM, DATA_KEY, iv);
  cipher.setAAD(Buffer.from(context, "utf8"));

  const ciphertext = Buffer.concat([cipher.update(String(value), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();

  return [VERSION, iv.toString("base64"), tag.toString("base64"), ciphertext.toString("base64")].join(
    ":",
  );
}

/**
 * Şifreyi çözer. Sürüm önekini taşımayan değerler şifrelenmeden önce
 * yazılmış eski kayıtlardır; onları olduğu gibi döndürürüz ki geçiş
 * sırasında eski satırlar okunabilir kalsın.
 */
export function decrypt(value, context) {
  if (value === null || value === undefined || value === "") return null;
  if (!String(value).startsWith(`${VERSION}:`)) return String(value);
  if (!context) throw new Error("decrypt() context (sütun adı) ister");

  const [, ivB64, tagB64, dataB64] = String(value).split(":");
  if (!ivB64 || !tagB64 || !dataB64) return null;

  try {
    const decipher = crypto.createDecipheriv(ALGORITHM, DATA_KEY, Buffer.from(ivB64, "base64"));
    decipher.setAAD(Buffer.from(context, "utf8"));
    decipher.setAuthTag(Buffer.from(tagB64, "base64"));

    return Buffer.concat([
      decipher.update(Buffer.from(dataB64, "base64")),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    // Bozuk veri ya da yanlış anahtar/context — çökmek yerine boş dönüyoruz.
    return null;
  }
}

/** Telefonu yalnızca rakamlara indirger: "+90 (555) 111 22 33" → "905551112233". */
export function normalizePhone(value) {
  if (!value) return null;
  const digits = String(value).replace(/\D/g, "");
  return digits || null;
}

/** TC kimlik: yalnızca rakamlar. */
export function normalizeNationalId(value) {
  if (!value) return null;
  const digits = String(value).replace(/\D/g, "");
  return digits || null;
}

/** T.C. kimlik numarasının kontrol basamaklarını doğrular; sahiplik doğrulamaz. */
export function isValidTurkishNationalId(value) {
  const digits = normalizeNationalId(value);
  if (!digits || !/^[1-9]\d{10}$/.test(digits)) return false;
  const digit = (index) => Number(digits[index]);
  const tenth = ((digit(0) + digit(2) + digit(4) + digit(6) + digit(8)) * 7 - (digit(1) + digit(3) + digit(5) + digit(7))) % 10;
  return tenth === digit(9) && [...digits.slice(0, 10)].reduce((sum, value) => sum + Number(value), 0) % 10 === digit(10);
}

/**
 * Kör indeks: şifreli sütunda eşitlik araması ve tekillik kısıtı için.
 * Deterministiktir (aynı girdi → aynı çıktı), ama anahtar olmadan geri
 * çevrilemez ve kaba kuvvetle denenemez.
 */
export function blindIndex(value) {
  if (value === null || value === undefined || value === "") return null;
  return crypto.createHmac("sha256", INDEX_KEY).update(String(value)).digest("hex");
}

/** Telefon için normalize + kör indeks. */
export function phoneIndex(value) {
  return blindIndex(normalizePhone(value));
}

/** TC kimlik için normalize + kör indeks. */
export function nationalIdIndex(value) {
  const normalized = String(value || "").trim().toUpperCase().replace(/[\s-]+/g, "");
  return blindIndex(normalized || null);
}
