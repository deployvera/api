-- 004 — Refresh token'lar (rotasyonlu, yeniden kullanım tespitli).
--
-- Tasarım:
--   * Ham jeton VERİTABANINDA TUTULMAZ; yalnızca SHA-256 özeti yazılır.
--     Jeton 48 rastgele bayt (384 bit) olduğu için düz özet yeterli —
--     kaba kuvvetle geri çevrilemez. Veritabanı sızarsa oturumlar
--     ele geçirilemez.
--   * Her giriş bir "aile" (family_id) başlatır. Tazeleme zinciri boyunca
--     aile aynı kalır; bir jeton kullanıldığında iptal edilip yerine
--     yenisi geçer (rotasyon).
--   * İptal edilmiş bir jeton tekrar sunulursa jeton çalınmış demektir:
--     ailenin tamamı iptal edilir (bkz. auth_refresh_revoke_family).
--     Tek istisna, aşağıdaki "yarış payı": aynı anda açılan iki sekme
--     aynı çerezle tazeleme isteyebilir, bu saldırı değildir.
--
-- Erişim iki yoldan:
--   * Kimlik doğrulanmadan ÖNCE (tazeleme, çıkış) → SECURITY DEFINER
--     fonksiyonlar. RLS'i atlarlar ama yüzeyleri dardır.
--   * Kimlik doğrulandıktan SONRA (cihaz listesi) → doğrudan tablo,
--     RLS ile kendi satırlarına sınırlı.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- Tekrar çalıştırılabilir: mevcut tabloya dokunulmaz, yoksa oturumlar düşerdi.
CREATE TABLE IF NOT EXISTS refresh_tokens (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    -- Ham jetonun SHA-256 özeti (64 hex karakter).
    token_hash  CHAR(64) NOT NULL UNIQUE,
    -- Aynı girişten türeyen tüm jetonlar; çalınma tespitinde topluca iptal.
    family_id   UUID NOT NULL,
    -- "Beni hatırla" işaretlenmişse jeton kalıcı çerezde ve uzun ömürlü.
    remembered  BOOLEAN NOT NULL DEFAULT false,
    user_agent  TEXT,
    ip          TEXT,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at  TIMESTAMPTZ NOT NULL,
    -- Rotasyonda ya da çıkışta dolar; NULL ise jeton hâlâ geçerli.
    revoked_at  TIMESTAMPTZ,
    -- Neden düştüğü: ROTATED | LOGOUT | REVOKED | REUSE. Ayrımı yapmak şart —
    -- rotasyonla düşen jeton kısa süre yeniden sunulabilir (sekme yarışı),
    -- çıkışla düşen jeton "oturum bitti" demektir, REUSE ise saldırı işareti.
    revoked_reason TEXT,
    -- Bu jetonun yerine geçen kaydın kimliği. Yabancı anahtar YOK: talep
    -- edilirken yerine geçecek satır henüz yazılmamış oluyor (aşağıya bak).
    -- Aynı zamanda ayırt edici işaret: DOLU ise jeton rotasyonla düştü,
    -- BOŞ ise çıkış ya da güvenlik iptaliyle düştü.
    replaced_by UUID
);

-- Zaman damgaları MUTLAKA timestamptz: Postgres UTC, uygulama sunucusu
-- başka bir saat diliminde olabilir. Saat dilimsiz TIMESTAMP okunduğunda
-- istemci onu kendi yerel saati sanar ve jetonlar saatlerce erken/geç
-- geçersizleşir. (Mevcut kurulumlar için dönüştürme.)
-- replaced_by üzerindeki yabancı anahtar kaldırıldı (mevcut kurulumlar için).
ALTER TABLE refresh_tokens DROP CONSTRAINT IF EXISTS refresh_tokens_replaced_by_fkey;
ALTER TABLE refresh_tokens ADD COLUMN IF NOT EXISTS revoked_reason TEXT;

ALTER TABLE refresh_tokens
    ALTER COLUMN created_at TYPE TIMESTAMPTZ,
    ALTER COLUMN expires_at TYPE TIMESTAMPTZ,
    ALTER COLUMN revoked_at TYPE TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS refresh_tokens_user_id_idx   ON refresh_tokens (user_id);
CREATE INDEX IF NOT EXISTS refresh_tokens_family_id_idx ON refresh_tokens (family_id);
CREATE INDEX IF NOT EXISTS refresh_tokens_expires_at_idx ON refresh_tokens (expires_at);

-- ------------------------------------------------------------------ RLS ----

ALTER TABLE refresh_tokens ENABLE ROW LEVEL SECURITY;

-- Kimliği doğrulanmış kullanıcı yalnızca kendi cihaz oturumlarını görür ve
-- yalnızca onları iptal edebilir. INSERT/DELETE yok: yeni jeton üretmek
-- ve silmek aşağıdaki fonksiyonların işi.
GRANT SELECT, UPDATE ON refresh_tokens TO hosting_app;

DROP POLICY IF EXISTS refresh_tokens_self_select ON refresh_tokens;
CREATE POLICY refresh_tokens_self_select ON refresh_tokens
    FOR SELECT TO hosting_app
    USING (user_id = app_current_user_id());

DROP POLICY IF EXISTS refresh_tokens_self_update ON refresh_tokens;
CREATE POLICY refresh_tokens_self_update ON refresh_tokens
    FOR UPDATE TO hosting_app
    USING (user_id = app_current_user_id())
    WITH CHECK (user_id = app_current_user_id());

-- -------------------------------------------- kimlik doğrulama yüzeyi ----

-- İmzası değişen fonksiyonların eski sürümleri aşırı yükleme olarak kalmasın.
DROP FUNCTION IF EXISTS auth_refresh_create(uuid, text, timestamp, uuid, boolean, text, text);
DROP FUNCTION IF EXISTS auth_refresh_create(uuid, text, timestamptz, uuid, boolean, text, text);
DROP FUNCTION IF EXISTS auth_refresh_lookup(text);
DROP FUNCTION IF EXISTS auth_refresh_claim(text, uuid);
DROP FUNCTION IF EXISTS auth_refresh_rotate(uuid, uuid);
DROP FUNCTION IF EXISTS auth_refresh_claim(text);
DROP FUNCTION IF EXISTS auth_refresh_link(uuid, uuid);

/**
 * Yeni oturum jetonu yazar. `p_family_id` NULL ise yeni bir aile başlar
 * (taze giriş); doluysa mevcut zincire eklenir (rotasyon).
 */
CREATE OR REPLACE FUNCTION auth_refresh_create(
    p_id         uuid,
    p_user_id    uuid,
    p_token_hash text,
    p_expires_at timestamptz,
    p_family_id  uuid DEFAULT NULL,
    p_remembered boolean DEFAULT false,
    p_user_agent text DEFAULT NULL,
    p_ip         text DEFAULT NULL
)
RETURNS TABLE (id uuid, family_id uuid, expires_at timestamptz)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    INSERT INTO refresh_tokens (
        id, user_id, token_hash, family_id, remembered, user_agent, ip, expires_at
    )
    VALUES (
        COALESCE(p_id, gen_random_uuid()), p_user_id, p_token_hash,
        COALESCE(p_family_id, gen_random_uuid()),
        p_remembered, p_user_agent, p_ip, p_expires_at
    )
    RETURNING refresh_tokens.id, refresh_tokens.family_id, refresh_tokens.expires_at;
$$;

/**
 * Jetonu ve sahibini tek sorguda getirir.
 *
 * İptal edilmiş jetonlar da döner — çağıran taraf "süresi geçmiş" ile
 * "çalınmış" arasındaki farkı `revoked_at`'e bakarak ayırt eder. Kullanıcı
 * durumu da burada geliyor ki askıya alınmış hesap tazeleme yapamasın.
 */
CREATE OR REPLACE FUNCTION auth_refresh_lookup(p_token_hash text)
RETURNS TABLE (
    id           uuid,
    user_id      uuid,
    family_id    uuid,
    remembered   boolean,
    expires_at   timestamptz,
    revoked_at   timestamptz,
    revoked_reason text,
    email        text,
    name         text,
    surname      text,
    role         text,
    status       text,
    created_at   timestamptz
)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT rt.id, rt.user_id, rt.family_id, rt.remembered, rt.expires_at,
           rt.revoked_at, rt.revoked_reason, u.email::text, u.name::text, u.surname::text,
           u.role::text, u.status::text, u.created_at
    FROM refresh_tokens rt
    JOIN users u ON u.id = rt.user_id
    WHERE rt.token_hash = p_token_hash
    LIMIT 1;
$$;

/**
 * Jetonu ATOMİK olarak "harcar": tek UPDATE ile iptal eder ve satırı döner.
 *
 * Yarışın burada çözülmesi şart. Önce okuyup sonra iptal etseydik aynı anda
 * gelen iki istek de geçerli görüp ikisi de yeni jeton üretirdi; ailede iki
 * geçerli zincir kalırdı. UPDATE ... WHERE revoked_at IS NULL yalnızca bir
 * isteğe satır döndürür, kaybeden boş alır ve yarış olarak sınıflandırılır.
 */
CREATE OR REPLACE FUNCTION auth_refresh_claim(p_token_hash text, p_next_id uuid)
RETURNS TABLE (
    id         uuid,
    user_id    uuid,
    family_id  uuid,
    remembered boolean,
    email      text,
    name       text,
    surname    text,
    role       text,
    status     text,
    created_at timestamptz
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    WITH claimed AS (
        UPDATE refresh_tokens rt
        -- İkisi aynı UPDATE'te: aralarında bir an bile "iptal ama zincirsiz"
        -- hali oluşsaydı, o anda gelen eşzamanlı istek jetonu çalıntı sanıp
        -- kullanıcının tüm oturumlarını düşürürdü.
        SET revoked_at = NOW(), replaced_by = p_next_id, revoked_reason = 'ROTATED'
        WHERE rt.token_hash = p_token_hash
          AND rt.revoked_at IS NULL
          AND rt.expires_at > NOW()
        RETURNING rt.id, rt.user_id, rt.family_id, rt.remembered
    )
    SELECT c.id, c.user_id, c.family_id, c.remembered,
           u.email::text, u.name::text, u.surname::text,
           u.role::text, u.status::text, u.created_at
    FROM claimed c
    JOIN users u ON u.id = c.user_id;
$$;

/** Tek jetonu iptal eder (çıkış). */
CREATE OR REPLACE FUNCTION auth_refresh_revoke(p_token_hash text)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    UPDATE refresh_tokens
    SET revoked_at = NOW(), revoked_reason = 'LOGOUT'
    WHERE token_hash = p_token_hash AND revoked_at IS NULL;
$$;

/**
 * Ailenin tamamını iptal eder. Yeniden kullanım tespitinde çağrılır:
 * jetonu çalan da meşru kullanıcı da yeniden giriş yapmak zorunda kalır.
 */
CREATE OR REPLACE FUNCTION auth_refresh_revoke_family(p_family_id uuid)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    affected integer;
BEGIN
    UPDATE refresh_tokens
    SET revoked_at = NOW(), revoked_reason = 'REUSE'
    WHERE family_id = p_family_id AND revoked_at IS NULL;

    GET DIAGNOSTICS affected = ROW_COUNT;
    RETURN affected;
END;
$$;

/** Süresi dolmuş kayıtları temizler (zamanlanmış görev için). */
CREATE OR REPLACE FUNCTION auth_refresh_prune()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    affected integer;
BEGIN
    DELETE FROM refresh_tokens
    WHERE expires_at < NOW() - INTERVAL '30 days';

    GET DIAGNOSTICS affected = ROW_COUNT;
    RETURN affected;
END;
$$;

REVOKE ALL ON FUNCTION auth_refresh_create(uuid, uuid, text, timestamptz, uuid, boolean, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth_refresh_lookup(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth_refresh_claim(text, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth_refresh_revoke(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth_refresh_revoke_family(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth_refresh_prune() FROM PUBLIC;

GRANT EXECUTE ON FUNCTION auth_refresh_create(uuid, uuid, text, timestamptz, uuid, boolean, text, text) TO hosting_app;
GRANT EXECUTE ON FUNCTION auth_refresh_lookup(text) TO hosting_app;
GRANT EXECUTE ON FUNCTION auth_refresh_claim(text, uuid) TO hosting_app;
GRANT EXECUTE ON FUNCTION auth_refresh_revoke(text) TO hosting_app;
GRANT EXECUTE ON FUNCTION auth_refresh_revoke_family(uuid) TO hosting_app;
GRANT EXECUTE ON FUNCTION auth_refresh_prune() TO hosting_app;
