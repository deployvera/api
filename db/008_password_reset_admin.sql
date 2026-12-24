-- 008 — Şifre sıfırlama, admin rol doğrulaması ve yönetici işlem kaydı.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ------------------------------------------------- şifre sıfırlama ----
--
-- Refresh token'larla aynı kurgu: ham jeton veritabanında DURMAZ, yalnızca
-- SHA-256 özeti. Jeton 32 rastgele bayt olduğu için düz özet yeterli.
-- Tek kullanımlık: `used_at` dolduğunda bir daha geçmez.

CREATE TABLE IF NOT EXISTS password_resets (
    id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash CHAR(64) NOT NULL UNIQUE,
    ip         TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL,
    used_at    TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS password_resets_user_id_idx ON password_resets (user_id);
CREATE INDEX IF NOT EXISTS password_resets_expires_idx ON password_resets (expires_at);

/** Sıfırlama isteği kaydeder. */
CREATE OR REPLACE FUNCTION auth_reset_create(
    p_user_id    uuid,
    p_token_hash text,
    p_expires_at timestamptz,
    p_ip         text DEFAULT NULL
)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    INSERT INTO password_resets (user_id, token_hash, expires_at, ip)
    VALUES (p_user_id, p_token_hash, p_expires_at, p_ip);
$$;

/**
 * Jetonu ATOMİK olarak harcar ve sahibini döner.
 *
 * Talep etme ve okuma tek UPDATE'te: önce okuyup sonra işaretleseydik aynı
 * bağlantıyı iki kez sunan biri parolayı iki kez değiştirebilirdi.
 */
CREATE OR REPLACE FUNCTION auth_reset_claim(p_token_hash text)
RETURNS TABLE (user_id uuid, email text)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    WITH claimed AS (
        UPDATE password_resets pr
        SET used_at = NOW()
        WHERE pr.token_hash = p_token_hash
          AND pr.used_at IS NULL
          AND pr.expires_at > NOW()
        RETURNING pr.user_id
    )
    SELECT c.user_id, u.email::text
    FROM claimed c
    JOIN users u ON u.id = c.user_id;
$$;

/** Parolayı değiştirir. Hash uygulamada üretiliyor. */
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
    SET password = p_password_hash, updated_at = NOW()
    WHERE id = p_user_id;

    GET DIAGNOSTICS updated = ROW_COUNT;
    RETURN updated > 0;
END;
$$;

/**
 * Kullanıcının bekleyen tüm sıfırlama bağlantılarını düşürür.
 * Yeni bir istek eskisini geçersiz kılmalı; aksi halde postasına erişen
 * biri eski bağlantıyı saklayıp sonra kullanabilir.
 */
CREATE OR REPLACE FUNCTION auth_reset_invalidate(p_user_id uuid)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    UPDATE password_resets SET used_at = NOW()
    WHERE user_id = p_user_id AND used_at IS NULL;
$$;

/**
 * Parola değişince kullanıcının TÜM oturumları düşer.
 *
 * Sıfırlamanın asıl amacı çoğu zaman "hesabıma başkası girdi" — oturumları
 * bırakmak, saldırganın erişimini olduğu gibi sürdürmesi demek olurdu.
 */
CREATE OR REPLACE FUNCTION auth_refresh_revoke_user(p_user_id uuid)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    affected integer;
BEGIN
    UPDATE refresh_tokens
    SET revoked_at = NOW(), revoked_reason = 'REVOKED'
    WHERE user_id = p_user_id AND revoked_at IS NULL;

    GET DIAGNOSTICS affected = ROW_COUNT;
    RETURN affected;
END;
$$;

-- ------------------------------------------------------------ admin ----

/**
 * Kullanıcının GÜNCEL rolü.
 *
 * Jetondaki rol giriş anının fotoğrafı: yetkisi alınan bir yönetici,
 * jetonu dolana dek (15 dk) yönetici kalırdı. Yönetici yetkisi için bu
 * pencere kabul edilemez, o yüzden her istekte veritabanına soruyoruz.
 */
CREATE OR REPLACE FUNCTION auth_user_role(p_user_id uuid)
RETURNS text
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT u.role::text FROM users u WHERE u.id = p_user_id;
$$;

/**
 * Yönetici işlem kaydı.
 *
 * Bir barındırma şirketinde "kim kimin hesabını askıya aldı", "kim kimin
 * kimlik bilgisini görüntüledi" sorularının cevabı olmalı. KVKK açısından
 * da erişim kaydı tutulması bekleniyor. Kayıtlar SİLİNEMEZ: uygulama
 * rolüne yalnızca ekleme ve okuma yetkisi veriliyor.
 */
CREATE TABLE IF NOT EXISTS admin_audit (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    admin_id    UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    action      TEXT NOT NULL,
    target_type TEXT,
    target_id   TEXT,
    detail      JSONB,
    ip          TEXT,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS admin_audit_admin_idx   ON admin_audit (admin_id, created_at DESC);
CREATE INDEX IF NOT EXISTS admin_audit_created_idx ON admin_audit (created_at DESC);

CREATE OR REPLACE FUNCTION admin_log(
    p_admin_id    uuid,
    p_action      text,
    p_target_type text DEFAULT NULL,
    p_target_id   text DEFAULT NULL,
    p_detail      jsonb DEFAULT NULL,
    p_ip          text DEFAULT NULL
)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    INSERT INTO admin_audit (admin_id, action, target_type, target_id, detail, ip)
    VALUES (p_admin_id, p_action, p_target_type, p_target_id, p_detail, p_ip);
$$;

-- ------------------------------------------------------------ yetki ----

REVOKE ALL ON FUNCTION auth_reset_create(uuid, text, timestamptz, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth_reset_claim(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth_set_password(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth_reset_invalidate(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth_refresh_revoke_user(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth_user_role(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_log(uuid, text, text, text, jsonb, text) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION auth_reset_create(uuid, text, timestamptz, text) TO hosting_app;
GRANT EXECUTE ON FUNCTION auth_reset_claim(text) TO hosting_app;
GRANT EXECUTE ON FUNCTION auth_set_password(uuid, text) TO hosting_app;
GRANT EXECUTE ON FUNCTION auth_reset_invalidate(uuid) TO hosting_app;
GRANT EXECUTE ON FUNCTION auth_refresh_revoke_user(uuid) TO hosting_app;
GRANT EXECUTE ON FUNCTION auth_user_role(uuid) TO hosting_app;
GRANT EXECUTE ON FUNCTION admin_log(uuid, text, text, text, jsonb, text) TO hosting_app;

-- İşlem kaydı değiştirilemez olmalı: ekleme fonksiyondan, silme/güncelleme yok.
GRANT SELECT ON admin_audit TO hosting_app;

-- ------------------------------------------------- yönetici sorguları ----
--
-- RLS yöneticiyi de bağlıyor: `users_self_select` yalnızca kendi satırını
-- gösteriyor. Politikaya "ya da admin ise" eklemek yerine, kimlik doğrulama
-- akışındaki desenin aynısını kullanıyoruz — yüzeyi daraltılmış birkaç
-- SECURITY DEFINER fonksiyon. Böylece "tüm kullanıcıları oku" yetkisi
-- uygulamanın tamamına değil, yalnızca bu fonksiyonlara ait oluyor ve
-- çağıran taraf her seferinde rolü açıkça doğrulamak zorunda kalıyor.

CREATE OR REPLACE FUNCTION admin_list_users(
    p_limit  integer DEFAULT 50,
    p_offset integer DEFAULT 0,
    p_search text DEFAULT NULL
)
RETURNS TABLE (
    id uuid, email text, name text, surname text, role text, status text,
    email_verified boolean, phone_verified boolean,
    created_at timestamptz, service_count bigint
)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT u.id, u.email::text, u.name::text, u.surname::text, u.role::text,
           u.status::text, u.email_verified, u.phone_verified, u.created_at,
           (SELECT count(*) FROM services s WHERE s.user_id = u.id)
    FROM users u
    WHERE p_search IS NULL
       OR u.email ILIKE '%' || p_search || '%'
       OR coalesce(u.name, '') ILIKE '%' || p_search || '%'
       OR coalesce(u.surname, '') ILIKE '%' || p_search || '%'
    ORDER BY u.created_at DESC
    LIMIT greatest(1, least(p_limit, 200)) OFFSET greatest(0, p_offset);
$$;

/**
 * Tek kullanıcının tüm alanları — şifreli olanlar dahil (uygulama çözer).
 * Bu fonksiyonu çağırmak kişisel veriye erişmektir; çağıran taraf işlemi
 * admin_audit'e yazmakla yükümlü.
 */
CREATE OR REPLACE FUNCTION admin_get_user(p_user_id uuid)
RETURNS TABLE (
    id uuid, email text, name text, surname text, phone text, address text,
    city text, country text, zip text, role text, status text,
    birthdate date, gender text, social_security_number text,
    email_verified boolean, phone_verified boolean,
    created_at timestamptz, updated_at timestamptz
)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT u.id, u.email::text, u.name::text, u.surname::text, u.phone::text,
           u.address::text, u.city::text, u.country::text, u.zip::text,
           u.role::text, u.status::text, u.birthdate, u.gender::text,
           u.social_security_number::text, u.email_verified, u.phone_verified,
           u.created_at, u.updated_at
    FROM users u WHERE u.id = p_user_id;
$$;

/** Hesabı askıya alır / geri açar. Rol DEĞİŞTİRİLEMEZ — ayrı bir iş. */
CREATE OR REPLACE FUNCTION admin_set_user_status(p_user_id uuid, p_status text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    updated integer;
BEGIN
    IF p_status NOT IN ('ACTIVE', 'SUSPENDED', 'BANNED') THEN
        RAISE EXCEPTION 'geçersiz durum: %', p_status;
    END IF;

    UPDATE users SET status = p_status, updated_at = NOW() WHERE id = p_user_id;
    GET DIAGNOSTICS updated = ROW_COUNT;
    RETURN updated > 0;
END;
$$;

/** Panel girişindeki sayaçlar. */
-- Yönetim özeti.
--
-- Dönüş tipi genişlediği için CREATE OR REPLACE yetmiyor; bu dosya her
-- migration'da yeniden çalıştığından önce düşürülmesi gerekiyor.
--
-- Fatura sütunları burada 0/NULL: `invoices` tablosu henüz yok (011'de
-- geliyor) ve `LANGUAGE sql` fonksiyonları — plpgsql'in aksine — gövdeyi
-- CREATE anında ayrıştırıp var olmayan bir tabloya değince hata veriyor.
-- Gerçek sorgu 022_admin_counts_invoices.sql'de invoices oluştuktan sonra
-- CREATE OR REPLACE ile takılıyor; bu dosyanın checksum'ı kilitli olduğu
-- için düzeltme burada değil, ileri bir migration'da yapılmalı.
DROP FUNCTION IF EXISTS admin_counts();

CREATE FUNCTION admin_counts()
RETURNS TABLE (
    users bigint, active_users bigint, pending_users bigint, suspended_users bigint,
    new_users_30d bigint,
    services bigint, active_services bigint, pending_services bigint,
    deployments bigint, live_deployments bigint, building_deployments bigint,
    failed_deployments bigint,
    invoices bigint, unpaid_invoices bigint, overdue_invoices bigint,
    revenue_month numeric, revenue_total numeric, outstanding numeric
)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT
        (SELECT count(*) FROM users),
        (SELECT count(*) FROM users WHERE status = 'ACTIVE'),
        (SELECT count(*) FROM users WHERE status = 'PENDING_VERIFICATION'),
        (SELECT count(*) FROM users WHERE status = 'SUSPENDED'),
        (SELECT count(*) FROM users WHERE created_at >= NOW() - INTERVAL '30 days'),
        (SELECT count(*) FROM services),
        (SELECT count(*) FROM services WHERE status = 'ACTIVE'),
        (SELECT count(*) FROM services WHERE status IN ('PENDING', 'PROVISIONING')),
        (SELECT count(*) FROM deployments),
        (SELECT count(*) FROM deployments WHERE status = 'LIVE'),
        (SELECT count(*) FROM deployments WHERE status IN ('QUEUED', 'BUILDING', 'STARTING')),
        (SELECT count(*) FROM deployments WHERE status = 'FAILED'),
        0::bigint, 0::bigint, 0::bigint,
        0::numeric, 0::numeric, 0::numeric;
$$;

/** İşlem kaydını okur. */
CREATE OR REPLACE FUNCTION admin_list_audit(p_limit integer DEFAULT 100)
RETURNS TABLE (
    id uuid, admin_email text, action text, target_type text,
    target_id text, detail jsonb, ip text, created_at timestamptz
)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT a.id, u.email::text, a.action, a.target_type, a.target_id,
           a.detail, a.ip, a.created_at
    FROM admin_audit a
    JOIN users u ON u.id = a.admin_id
    ORDER BY a.created_at DESC
    LIMIT greatest(1, least(p_limit, 500));
$$;

REVOKE ALL ON FUNCTION admin_list_users(integer, integer, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_get_user(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_set_user_status(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_counts() FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_list_audit(integer) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION admin_list_users(integer, integer, text) TO hosting_app;
GRANT EXECUTE ON FUNCTION admin_get_user(uuid) TO hosting_app;
GRANT EXECUTE ON FUNCTION admin_set_user_status(uuid, text) TO hosting_app;
GRANT EXECUTE ON FUNCTION admin_counts() TO hosting_app;
GRANT EXECUTE ON FUNCTION admin_list_audit(integer) TO hosting_app;
