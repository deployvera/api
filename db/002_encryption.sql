-- 002 — Hassas alanların şifrelenmesi.
--
-- TC kimlik, telefon ve adres geri döndürülebilir olmak zorunda (fatura,
-- SMS, kimlik doğrulama), bu yüzden hash'lenemezler. Uygulama bunları
-- AES-256-GCM ile şifreleyip yazıyor (src/config/crypto.js).
--
-- Şifreli değer her seferinde farklı olduğu için bu sütunlarda WHERE
-- çalışmaz. Aranması gereken iki alan için "kör indeks" sütunu ekliyoruz:
-- değerin HMAC'i. Tekillik kısıtı da bunun üzerinden kuruluyor.

-- Şifreli metin VARCHAR(50)'ye sığmaz.
ALTER TABLE users ALTER COLUMN phone TYPE TEXT;
ALTER TABLE users ALTER COLUMN social_security_number TYPE TEXT;

ALTER TABLE users ADD COLUMN IF NOT EXISTS phone_hash VARCHAR(64);
ALTER TABLE users ADD COLUMN IF NOT EXISTS national_id_hash VARCHAR(64);

-- Aynı telefon/TC ile ikinci hesap açılmasın. Kısmi indeks: alan boş
-- bırakılan hesaplar birbirini engellemez.
CREATE UNIQUE INDEX IF NOT EXISTS users_phone_hash_key
    ON users (phone_hash) WHERE phone_hash IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS users_national_id_hash_key
    ON users (national_id_hash) WHERE national_id_hash IS NOT NULL;

COMMENT ON COLUMN users.phone IS
    'AES-256-GCM şifreli (v1:iv:tag:ct). Arama için phone_hash kullanın.';
COMMENT ON COLUMN users.social_security_number IS
    'TC kimlik — AES-256-GCM şifreli. Arama için national_id_hash kullanın.';
COMMENT ON COLUMN users.address IS 'AES-256-GCM şifreli.';
COMMENT ON COLUMN users.phone_hash IS 'HMAC-SHA256 kör indeks (rakamlara indirgenmiş telefon).';
COMMENT ON COLUMN users.national_id_hash IS 'HMAC-SHA256 kör indeks (rakamlara indirgenmiş TC).';
