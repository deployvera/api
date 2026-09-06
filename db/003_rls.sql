-- 003 — Satır seviyesi güvenlik (RLS).
--
-- ÖNEMLİ: RLS, tablonun sahibini ve superuser'ı bağlamaz. Uygulama şu an
-- `tiramisu` (superuser) ile bağlanıyorsa politikalar hiçbir şey yapmaz.
-- Bu yüzden ayrı bir uygulama rolü açıyoruz ve API'nin bu rolle bağlanması
-- gerekiyor (.env → DB_USER=hosting_app).
--
-- Kurgu:
--   * hosting_app users tablosunda YALNIZCA kendi satırını görür/günceller.
--     `app.user_id` oturum değişkeni her istekte işlem içinde set edilir.
--   * Giriş/kayıt akışı henüz "kendi satırını" bilemez (e-postadan kullanıcı
--     aranıyor). Bu yüzden kimlik doğrulama sorguları SECURITY DEFINER
--     fonksiyonlar üzerinden yapılır: tablonun tamamına erişim uygulamada
--     değil, yüzeyi daraltılmış bu birkaç fonksiyonda.

-- ---------------------------------------------------------------- rol ----

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hosting_app') THEN
        -- Geliştirme parolası. ÜRETİMDE MUTLAKA DEĞİŞTİRİN:
        --   ALTER ROLE hosting_app PASSWORD '...';
        CREATE ROLE hosting_app LOGIN PASSWORD 'hosting_app_dev_pw';
    END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO hosting_app;

-- Tablo geneline INSERT/DELETE yok: kayıt yalnızca auth_register()'dan geçer.
GRANT SELECT, UPDATE ON users TO hosting_app;

-- ------------------------------------------------------------ politika ----

/**
 * İstek sahibinin kullanıcı kimliği. Ayarlanmamışsa NULL döner; NULL ile
 * karşılaştırma hiçbir satırı eşlemez, yani "kimlik yoksa veri yok".
 */
CREATE OR REPLACE FUNCTION app_current_user_id() RETURNS uuid
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT NULLIF(current_setting('app.user_id', true), '')::uuid;
$$;

ALTER TABLE users ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS users_self_select ON users;
CREATE POLICY users_self_select ON users
    FOR SELECT TO hosting_app
    USING (id = app_current_user_id());

DROP POLICY IF EXISTS users_self_update ON users;
CREATE POLICY users_self_update ON users
    FOR UPDATE TO hosting_app
    USING (id = app_current_user_id())
    WITH CHECK (id = app_current_user_id());

-- --------------------------------------------- kimlik doğrulama yüzeyi ----

-- Dönüş tipi timestamp'ten timestamptz'ye geçtiği için önce düşürülmeli:
-- CREATE OR REPLACE bir fonksiyonun dönüş tipini değiştiremez.
DROP FUNCTION IF EXISTS auth_find_by_email(text);
DROP FUNCTION IF EXISTS auth_register(text, text, text, text, text, text, text, text, text, text, text, date, text, text, text);

/** Girişte / OTP akışında e-postadan kullanıcıyı bulur. */
CREATE OR REPLACE FUNCTION auth_find_by_email(p_email text)
RETURNS TABLE (
    id uuid,
    email text,
    password text,
    name text,
    surname text,
    phone text,
    role text,
    status text,
    created_at timestamptz
)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT u.id, u.email::text, u.password::text, u.name::text, u.surname::text,
           u.phone::text, u.role::text, u.status::text, u.created_at
    FROM users u
    WHERE lower(u.email) = lower(p_email)
    LIMIT 1;
$$;

/** Kayıtta çakışma kontrolü — e-posta, telefon ya da TC daha önce alınmış mı. */
CREATE OR REPLACE FUNCTION auth_identity_exists(
    p_email text,
    p_phone_hash text DEFAULT NULL,
    p_national_id_hash text DEFAULT NULL
)
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT EXISTS (
        SELECT 1 FROM users u
        WHERE lower(u.email) = lower(p_email)
           OR (p_phone_hash IS NOT NULL AND u.phone_hash = p_phone_hash)
           OR (p_national_id_hash IS NOT NULL AND u.national_id_hash = p_national_id_hash)
    );
$$;

/**
 * Yeni kullanıcı. Şifreleme uygulamada yapılır; buraya gelen `p_phone`,
 * `p_address` ve `p_national_id` zaten şifreli metinlerdir, `*_hash`
 * alanları ise kör indeks.
 */
CREATE OR REPLACE FUNCTION auth_register(
    p_email text,
    p_password text,
    p_name text DEFAULT NULL,
    p_surname text DEFAULT NULL,
    p_phone text DEFAULT NULL,
    p_phone_hash text DEFAULT NULL,
    p_address text DEFAULT NULL,
    p_city text DEFAULT NULL,
    p_country text DEFAULT NULL,
    p_zip text DEFAULT NULL,
    p_role text DEFAULT 'user',
    p_birthdate date DEFAULT NULL,
    p_gender text DEFAULT NULL,
    p_national_id text DEFAULT NULL,
    p_national_id_hash text DEFAULT NULL
)
RETURNS TABLE (
    id uuid,
    email text,
    name text,
    surname text,
    role text,
    status text,
    created_at timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    RETURN QUERY
    INSERT INTO users (
        email, password, name, surname, phone, phone_hash, address, city,
        country, zip, role, status, birthdate, gender,
        social_security_number, national_id_hash, email_verified, phone_verified
    )
    VALUES (
        p_email, p_password, p_name, p_surname, p_phone, p_phone_hash, p_address,
        p_city, p_country, p_zip,
        -- Rol dışarıdan seçilemez: kayıt her zaman normal kullanıcıdır.
        'user',
        'PENDING_VERIFICATION', p_birthdate, p_gender,
        p_national_id, p_national_id_hash, false, false
    )
    RETURNING users.id, users.email::text, users.name::text, users.surname::text,
              users.role::text, users.status::text, users.created_at;
END;
$$;

/** OTP doğrulandığında hesabı açar. */
CREATE OR REPLACE FUNCTION auth_mark_verified(p_user_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    updated integer;
BEGIN
    UPDATE users
    SET status = 'ACTIVE',
        email_verified = true,
        phone_verified = (phone IS NOT NULL),
        updated_at = NOW()
    WHERE id = p_user_id AND status = 'PENDING_VERIFICATION';

    GET DIAGNOSTICS updated = ROW_COUNT;
    RETURN updated > 0;
END;
$$;

-- Bu fonksiyonlar RLS'i atladığı için herkese açık olmamalı.
REVOKE ALL ON FUNCTION auth_find_by_email(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth_identity_exists(text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth_register(text, text, text, text, text, text, text, text, text, text, text, date, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth_mark_verified(uuid) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION auth_find_by_email(text) TO hosting_app;
GRANT EXECUTE ON FUNCTION auth_identity_exists(text, text, text) TO hosting_app;
GRANT EXECUTE ON FUNCTION auth_register(text, text, text, text, text, text, text, text, text, text, text, date, text, text, text) TO hosting_app;
GRANT EXECUTE ON FUNCTION auth_mark_verified(uuid) TO hosting_app;
