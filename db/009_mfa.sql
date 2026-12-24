-- Önceki adı admin_mfa idi; ikinci faktör tüm kullanıcılara açıldı.
DROP TABLE IF EXISTS admin_mfa;

-- 009 — İki adımlı doğrulama (tüm kullanıcılar).
--
-- Yöntem TOTP: kod telefondaki uygulamada çevrimdışı üretiliyor, ağdan hiç
-- geçmiyor. E-posta kodu bilinçli olarak TERCİH EDİLMEDİ — şifre sıfırlama
-- zaten e-postaya gidiyor, dolayısıyla posta kutusunu ele geçiren biri hem
-- parolayı sıfırlar hem "ikinci" faktörü geçerdi; aynı faktör iki kez
-- kullanılmış olurdu.
--
-- Sıradan kullanıcıda isteğe bağlı, YÖNETİCİDE ZORUNLU: rol admin ise
-- kapatılamıyor (aşağıdaki mfa_guard tetikleyicisi). Yetkinin
-- büyüklüğü ikinci faktörü pazarlık konusu olmaktan çıkarıyor.

CREATE TABLE IF NOT EXISTS user_mfa (
    user_id        UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    -- TOTP gizli anahtarı ŞİFRELİ duruyor (AES-256-GCM, uygulama tarafında).
    -- Düz saklansaydı veritabanını okuyan biri geçerli kod üretebilirdi.
    totp_secret    TEXT NOT NULL,
    enabled_at     TIMESTAMPTZ,
    -- Tek kullanımlık kurtarma kodlarının SHA-256 özetleri.
    recovery_codes JSONB NOT NULL DEFAULT '[]'::jsonb,
    last_used_at   TIMESTAMPTZ,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

/** Kurulum başlatır ya da yeniden başlatır (henüz etkin değil). */
CREATE OR REPLACE FUNCTION mfa_stage(p_user_id uuid, p_secret text)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    INSERT INTO user_mfa (user_id, totp_secret, enabled_at, recovery_codes)
    VALUES (p_user_id, p_secret, NULL, '[]'::jsonb)
    ON CONFLICT (user_id) DO UPDATE
    SET totp_secret = EXCLUDED.totp_secret,
        enabled_at = NULL,
        recovery_codes = '[]'::jsonb,
        updated_at = NOW();
$$;

/** Doğru kod girildiğinde etkinleştirir ve kurtarma kodlarını yazar. */
CREATE OR REPLACE FUNCTION mfa_enable(p_user_id uuid, p_recovery jsonb)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    UPDATE user_mfa
    SET enabled_at = NOW(), recovery_codes = p_recovery, updated_at = NOW()
    WHERE user_id = p_user_id;
$$;

CREATE OR REPLACE FUNCTION mfa_get(p_user_id uuid)
RETURNS TABLE (totp_secret text, enabled_at timestamptz, recovery_codes jsonb)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT m.totp_secret, m.enabled_at, m.recovery_codes
    FROM user_mfa m WHERE m.user_id = p_user_id;
$$;

/**
 * Yönetici hesabında ikinci faktör kapatılamaz.
 *
 * Uygulamada kontrol etmek yetmez: bir hata ya da elle atılan bir sorgu
 * yöneticiyi korumasız bırakabilir. Kural veritabanında.
 */
CREATE OR REPLACE FUNCTION mfa_admin_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
    target uuid;
    role_name text;
BEGIN
    target := COALESCE(OLD.user_id, NEW.user_id);
    SELECT u.role INTO role_name FROM users u WHERE u.id = target;

    IF role_name <> 'admin' THEN
        RETURN COALESCE(NEW, OLD);
    END IF;

    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'yönetici hesabında iki adımlı doğrulama kapatılamaz';
    END IF;

    IF OLD.enabled_at IS NOT NULL AND NEW.enabled_at IS NULL THEN
        RAISE EXCEPTION 'yönetici hesabında iki adımlı doğrulama kapatılamaz';
    END IF;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS mfa_admin_guard_trg ON user_mfa;
CREATE TRIGGER mfa_admin_guard_trg
    BEFORE UPDATE OR DELETE ON user_mfa
    FOR EACH ROW EXECUTE FUNCTION mfa_admin_guard();

/** İkinci faktörü kapatır — yönetici olmayanlar için. */
CREATE OR REPLACE FUNCTION mfa_disable(p_user_id uuid)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    DELETE FROM user_mfa WHERE user_id = p_user_id;
$$;

/** Kullanılan kurtarma kodunu listeden düşürür — tek kullanımlık. */
CREATE OR REPLACE FUNCTION mfa_consume_recovery(p_user_id uuid, p_hash text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    updated integer;
BEGIN
    UPDATE user_mfa
    SET recovery_codes = recovery_codes - p_hash,
        last_used_at = NOW(),
        updated_at = NOW()
    WHERE user_id = p_user_id AND recovery_codes ? p_hash;

    GET DIAGNOSTICS updated = ROW_COUNT;
    RETURN updated > 0;
END;
$$;

CREATE OR REPLACE FUNCTION mfa_touch(p_user_id uuid)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    UPDATE user_mfa SET last_used_at = NOW() WHERE user_id = p_user_id;
$$;

REVOKE ALL ON FUNCTION mfa_stage(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION mfa_disable(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION mfa_enable(uuid, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION mfa_get(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION mfa_consume_recovery(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION mfa_touch(uuid) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION mfa_stage(uuid, text) TO hosting_app;
GRANT EXECUTE ON FUNCTION mfa_disable(uuid) TO hosting_app;
GRANT EXECUTE ON FUNCTION mfa_enable(uuid, jsonb) TO hosting_app;
GRANT EXECUTE ON FUNCTION mfa_get(uuid) TO hosting_app;
GRANT EXECUTE ON FUNCTION mfa_consume_recovery(uuid, text) TO hosting_app;
GRANT EXECUTE ON FUNCTION mfa_touch(uuid) TO hosting_app;

/**
 * Kimliğe göre kullanıcı — giriş akışının ikinci adımı için.
 *
 * O anda henüz oturum yok, dolayısıyla RLS bağlamı da yok; doğrudan
 * okuma boş döner. E-postaya göre arayan kardeşiyle aynı desen.
 */
CREATE OR REPLACE FUNCTION auth_find_by_id(p_user_id uuid)
RETURNS TABLE (
    id uuid, email text, name text, surname text, role text,
    status text, created_at timestamptz
)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT u.id, u.email::text, u.name::text, u.surname::text,
           u.role::text, u.status::text, u.created_at
    FROM users u WHERE u.id = p_user_id;
$$;

REVOKE ALL ON FUNCTION auth_find_by_id(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth_find_by_id(uuid) TO hosting_app;
