-- 010 — Şifre değiştirme, süre dolumu ve yönetici sıfırlaması.

ALTER TABLE users ADD COLUMN IF NOT EXISTS password_changed_at TIMESTAMPTZ;
-- Mevcut kullanıcılar için başlangıç: kayıt tarihi.
UPDATE users SET password_changed_at = created_at WHERE password_changed_at IS NULL;
ALTER TABLE users ALTER COLUMN password_changed_at SET DEFAULT NOW();

/*
 * Yönetici geçici şifre atadığında ya da kullanıcı ilk girişinde zorunlu
 * değişiklik. Süre dolumundan ayrı tutuluyor: biri politika, diğeri olay.
 */
ALTER TABLE users ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN NOT NULL DEFAULT false;

/*
 * Süre dolumu varsayılan olarak AÇIK; kullanıcı ayarlardan kapatabiliyor.
 *
 * Not: düzenli şifre değiştirme zorunluluğu güncel güvenlik rehberlerinde
 * (NIST SP 800-63B, NCSC) ÖNERİLMİYOR — kullanıcıları Parola1 → Parola2
 * gibi tahmin edilebilir varyasyonlara ve şifreyi bir yere yazmaya itiyor.
 * Ürün kararı olarak açık bırakıldı, kapatma seçeneği kullanıcıda.
 */
ALTER TABLE users ADD COLUMN IF NOT EXISTS password_expiry_enabled BOOLEAN NOT NULL DEFAULT true;

/** Parolayı değiştirir ve politika alanlarını tazeler. */
CREATE OR REPLACE FUNCTION auth_set_password(p_user_id uuid, p_password_hash text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    updated integer;
BEGIN
    UPDATE users
    SET password = p_password_hash,
        password_changed_at = NOW(),
        must_change_password = false,
        updated_at = NOW()
    WHERE id = p_user_id;

    GET DIAGNOSTICS updated = ROW_COUNT;
    RETURN updated > 0;
END;
$$;

/** Yönetici geçici şifre atadığında: değiştirme zorunlu işaretlenir. */
CREATE OR REPLACE FUNCTION auth_set_temp_password(p_user_id uuid, p_password_hash text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    updated integer;
BEGIN
    UPDATE users
    SET password = p_password_hash,
        password_changed_at = NOW(),
        must_change_password = true,
        updated_at = NOW()
    WHERE id = p_user_id;

    GET DIAGNOSTICS updated = ROW_COUNT;
    RETURN updated > 0;
END;
$$;

/** Şifre politikası durumu — giriş akışı buna bakıyor. */
CREATE OR REPLACE FUNCTION auth_password_state(p_user_id uuid)
RETURNS TABLE (
    password_changed_at timestamptz,
    must_change_password boolean,
    password_expiry_enabled boolean
)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT u.password_changed_at, u.must_change_password, u.password_expiry_enabled
    FROM users u WHERE u.id = p_user_id;
$$;

/** Kullanıcı süre dolumunu açıp kapatabiliyor. */
CREATE OR REPLACE FUNCTION auth_set_expiry_policy(p_user_id uuid, p_enabled boolean)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    UPDATE users
    SET password_expiry_enabled = p_enabled, updated_at = NOW()
    WHERE id = p_user_id;
$$;

/** Parola doğrulaması için hash — kimliğe göre (oturum bağlamı yokken). */
CREATE OR REPLACE FUNCTION auth_password_hash(p_user_id uuid)
RETURNS text
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT u.password::text FROM users u WHERE u.id = p_user_id;
$$;

REVOKE ALL ON FUNCTION auth_set_temp_password(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth_password_state(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth_set_expiry_policy(uuid, boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth_password_hash(uuid) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION auth_set_temp_password(uuid, text) TO hosting_app;
GRANT EXECUTE ON FUNCTION auth_password_state(uuid) TO hosting_app;
GRANT EXECUTE ON FUNCTION auth_set_expiry_policy(uuid, boolean) TO hosting_app;
GRANT EXECUTE ON FUNCTION auth_password_hash(uuid) TO hosting_app;
