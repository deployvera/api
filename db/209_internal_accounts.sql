-- 208 — Örnek Workspace: yönetici tarafından açılan geçici (kullanıcı adlı) hesaplar.
-- Yalnız INTERNAL_MODE=true kurulumunda kullanılır; diğer kurulumlarda sütunlar NULL kalır,
-- davranış değişmez. Okuma/yazma RLS'e takılmasın diye SECURITY DEFINER fonksiyonlarından geçer
-- (auth_password_state / auth_find_by_email ile aynı desen).

ALTER TABLE users ADD COLUMN IF NOT EXISTS username text;
ALTER TABLE users ADD COLUMN IF NOT EXISTS account_expires_at timestamptz;
ALTER TABLE users ADD COLUMN IF NOT EXISTS created_by_admin_id uuid REFERENCES users(id) ON DELETE SET NULL;
-- Yönetici devre dışı bıraktığında dolar; NULL = etkin.
ALTER TABLE users ADD COLUMN IF NOT EXISTS account_disabled_at timestamptz;
-- Süresi dolan hesabın çalışan uygulamaları en son ne zaman durduruldu (iş her turda tekrar etmesin).
ALTER TABLE users ADD COLUMN IF NOT EXISTS account_expiry_stopped_at timestamptz;

ALTER TABLE users DROP CONSTRAINT IF EXISTS users_username_format;
ALTER TABLE users ADD CONSTRAINT users_username_format
  CHECK (username IS NULL OR username ~ '^[a-z0-9._-]{3,32}$');

CREATE UNIQUE INDEX IF NOT EXISTS users_username_unique ON users (lower(username)) WHERE username IS NOT NULL;
CREATE INDEX IF NOT EXISTS users_account_expires_idx ON users (account_expires_at) WHERE account_expires_at IS NOT NULL;

-- Giriş: kullanıcı adından e-postaya (e-posta ile aynı auth_find_by_email yoluna bağlanır).
CREATE OR REPLACE FUNCTION auth_email_for_username(p_username text)
RETURNS text
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT u.email::text FROM users u WHERE lower(u.username) = lower(p_username) LIMIT 1;
$$;

-- Her istekte (kısa Redis önbelleğiyle) sorulan ucuz erişim durumu.
CREATE OR REPLACE FUNCTION auth_account_access(p_user_id uuid)
RETURNS TABLE (username text, account_expires_at timestamptz, account_disabled boolean)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT u.username::text, u.account_expires_at, (u.account_disabled_at IS NOT NULL)
    FROM users u WHERE u.id = p_user_id;
$$;

CREATE OR REPLACE FUNCTION admin_internal_account_row(p_id uuid)
RETURNS TABLE (
    id uuid, username text, email text, name text, account_expires_at timestamptz,
    account_disabled boolean, created_at timestamptz, last_login_at timestamptz, project_count integer
)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT u.id, u.username::text, u.email::text, u.name::text, u.account_expires_at,
           (u.account_disabled_at IS NOT NULL), u.created_at,
           (SELECT max(l.created_at) FROM login_events l WHERE l.user_id = u.id AND l.success),
           (SELECT count(*)::int FROM deployments d WHERE d.user_id = u.id)
    FROM users u
    WHERE (p_id IS NULL OR u.id = p_id)
      AND u.role <> 'admin'
      AND (u.username IS NOT NULL OR u.account_expires_at IS NOT NULL)
    ORDER BY u.created_at DESC;
$$;

CREATE OR REPLACE FUNCTION admin_create_internal_account(
    p_admin_id uuid, p_username text, p_name text, p_email text, p_password_hash text, p_expires_at timestamptz
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    new_id uuid;
BEGIN
    INSERT INTO users (
        email, password, name, role, status, email_verified, phone_verified,
        must_change_password, password_changed_at,
        username, account_expires_at, created_by_admin_id
    )
    VALUES (
        p_email, p_password_hash, p_name, 'user', 'ACTIVE', true, false,
        true, NOW(),
        lower(p_username), p_expires_at, p_admin_id
    )
    RETURNING users.id INTO new_id;
    RETURN new_id;
END;
$$;

-- Süre/devre dışı değişikliği. Yalnız yönetici açımlı hesaplara (kullanıcı adı ya da süre taşıyan) dokunur.
-- Süre uzatılınca "uygulamalar durduruldu" işareti sıfırlanır; girişi yeniden açar, uygulamaları kullanıcı başlatır.
CREATE OR REPLACE FUNCTION admin_update_internal_account(
    p_id uuid, p_set_expiry boolean, p_expires_at timestamptz, p_set_disabled boolean, p_disabled boolean
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    changed integer;
BEGIN
    UPDATE users u SET
        account_expires_at = CASE WHEN p_set_expiry THEN p_expires_at ELSE u.account_expires_at END,
        account_expiry_stopped_at = CASE WHEN p_set_expiry THEN NULL ELSE u.account_expiry_stopped_at END,
        account_disabled_at = CASE
            WHEN NOT p_set_disabled THEN u.account_disabled_at
            WHEN p_disabled THEN COALESCE(u.account_disabled_at, NOW())
            ELSE NULL END,
        updated_at = NOW()
    WHERE u.id = p_id AND u.role <> 'admin' AND (u.username IS NOT NULL OR u.account_expires_at IS NOT NULL);
    GET DIAGNOSTICS changed = ROW_COUNT;
    RETURN changed > 0;
END;
$$;

-- Geçici şifre: auth_set_temp_password'in yönetici açımlı hesaplarla sınırlı hâli.
CREATE OR REPLACE FUNCTION admin_reset_internal_account_password(p_id uuid, p_password_hash text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    changed integer;
BEGIN
    UPDATE users u SET password = p_password_hash, must_change_password = true,
        password_changed_at = NOW(), updated_at = NOW()
    WHERE u.id = p_id AND u.role <> 'admin' AND (u.username IS NOT NULL OR u.account_expires_at IS NOT NULL);
    GET DIAGNOSTICS changed = ROW_COUNT;
    RETURN changed > 0;
END;
$$;

-- Süresi dolup uygulamaları henüz durdurulmamış hesaplar (yöneticiler hariç).
CREATE OR REPLACE FUNCTION admin_internal_accounts_to_stop(p_limit integer DEFAULT 50)
RETURNS TABLE (id uuid, username text, account_expires_at timestamptz, created_by_admin_id uuid)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT u.id, u.username::text, u.account_expires_at, u.created_by_admin_id
    FROM users u
    WHERE u.account_expires_at IS NOT NULL AND u.account_expires_at <= NOW()
      AND u.role <> 'admin'
      AND (u.account_expiry_stopped_at IS NULL OR u.account_expiry_stopped_at < u.account_expires_at)
    ORDER BY u.account_expires_at
    LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 50), 200));
$$;

CREATE OR REPLACE FUNCTION admin_mark_internal_account_stopped(p_id uuid)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    UPDATE users SET account_expiry_stopped_at = NOW() WHERE id = p_id;
$$;

REVOKE ALL ON FUNCTION auth_email_for_username(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth_account_access(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_internal_account_row(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_create_internal_account(uuid, text, text, text, text, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_update_internal_account(uuid, boolean, timestamptz, boolean, boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_reset_internal_account_password(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_internal_accounts_to_stop(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_mark_internal_account_stopped(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth_email_for_username(text) TO hosting_app;
GRANT EXECUTE ON FUNCTION auth_account_access(uuid) TO hosting_app;
GRANT EXECUTE ON FUNCTION admin_internal_account_row(uuid) TO hosting_app;
GRANT EXECUTE ON FUNCTION admin_create_internal_account(uuid, text, text, text, text, timestamptz) TO hosting_app;
GRANT EXECUTE ON FUNCTION admin_update_internal_account(uuid, boolean, timestamptz, boolean, boolean) TO hosting_app;
GRANT EXECUTE ON FUNCTION admin_reset_internal_account_password(uuid, text) TO hosting_app;
GRANT EXECUTE ON FUNCTION admin_internal_accounts_to_stop(integer) TO hosting_app;
GRANT EXECUTE ON FUNCTION admin_mark_internal_account_stopped(uuid) TO hosting_app;
