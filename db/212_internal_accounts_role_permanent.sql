-- 212 — Örnek Workspace: yönetici açımlı hesaplarda rol (user/admin) ve süresiz hesap.
-- 209'u tamamlar; 209 değiştirilmez. Mevcut yöneticiler (kullanıcı adı ve süre taşımayan satırlar)
-- bu işlevlerin kapsamına GİRMEZ: hesap yönetimi yalnız kullanıcı adı ya da süre taşıyan satırlara dokunur.
-- Geri alma: 209'daki eski imzalı işlevleri yeniden oluşturmak yeterlidir; veri değişmez.

DROP FUNCTION IF EXISTS admin_internal_account_row(uuid);
CREATE FUNCTION admin_internal_account_row(p_id uuid)
RETURNS TABLE (
    id uuid, username text, email text, name text, role text, must_change_password boolean,
    account_expires_at timestamptz, account_disabled boolean, created_at timestamptz,
    last_login_at timestamptz, project_count integer
)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT u.id, u.username::text, u.email::text, u.name::text, u.role::text, u.must_change_password,
           u.account_expires_at, (u.account_disabled_at IS NOT NULL), u.created_at,
           (SELECT max(l.created_at) FROM login_events l WHERE l.user_id = u.id AND l.success),
           (SELECT count(*)::int FROM deployments d WHERE d.user_id = u.id)
    FROM users u
    WHERE (p_id IS NULL OR u.id = p_id)
      AND (u.username IS NOT NULL OR u.account_expires_at IS NOT NULL)
    ORDER BY u.created_at DESC;
$$;

DROP FUNCTION IF EXISTS admin_create_internal_account(uuid, text, text, text, text, timestamptz);
CREATE FUNCTION admin_create_internal_account(
    p_admin_id uuid, p_username text, p_name text, p_email text, p_password_hash text,
    p_expires_at timestamptz, p_role text DEFAULT 'user'
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    new_id uuid;
BEGIN
    IF p_role NOT IN ('user', 'admin') THEN
        RAISE EXCEPTION 'invalid role' USING ERRCODE = '22023';
    END IF;
    -- must_change_password=true: ilk girişte yeni şifre belirlemeden oturum açılmaz.
    INSERT INTO users (
        email, password, name, role, status, email_verified, phone_verified,
        must_change_password, password_changed_at,
        username, account_expires_at, created_by_admin_id
    )
    VALUES (
        p_email, p_password_hash, p_name, p_role, 'ACTIVE', true, false,
        true, NOW(),
        lower(p_username), p_expires_at, p_admin_id
    )
    RETURNING users.id INTO new_id;
    RETURN new_id;
END;
$$;

DROP FUNCTION IF EXISTS admin_update_internal_account(uuid, boolean, timestamptz, boolean, boolean);
CREATE FUNCTION admin_update_internal_account(
    p_id uuid, p_set_expiry boolean, p_expires_at timestamptz, p_set_disabled boolean, p_disabled boolean,
    p_set_role boolean DEFAULT false, p_role text DEFAULT NULL
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    changed integer;
BEGIN
    IF p_set_role AND p_role NOT IN ('user', 'admin') THEN
        RAISE EXCEPTION 'invalid role' USING ERRCODE = '22023';
    END IF;
    UPDATE users u SET
        account_expires_at = CASE WHEN p_set_expiry THEN p_expires_at ELSE u.account_expires_at END,
        account_expiry_stopped_at = CASE WHEN p_set_expiry THEN NULL ELSE u.account_expiry_stopped_at END,
        account_disabled_at = CASE
            WHEN NOT p_set_disabled THEN u.account_disabled_at
            WHEN p_disabled THEN COALESCE(u.account_disabled_at, NOW())
            ELSE NULL END,
        role = CASE WHEN p_set_role THEN p_role ELSE u.role END,
        updated_at = NOW()
    WHERE u.id = p_id AND (u.username IS NOT NULL OR u.account_expires_at IS NOT NULL);
    GET DIAGNOSTICS changed = ROW_COUNT;
    RETURN changed > 0;
END;
$$;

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
    WHERE u.id = p_id AND (u.username IS NOT NULL OR u.account_expires_at IS NOT NULL);
    GET DIAGNOSTICS changed = ROW_COUNT;
    RETURN changed > 0;
END;
$$;

REVOKE ALL ON FUNCTION admin_internal_account_row(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_create_internal_account(uuid, text, text, text, text, timestamptz, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_update_internal_account(uuid, boolean, timestamptz, boolean, boolean, boolean, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_reset_internal_account_password(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_internal_account_row(uuid) TO hosting_app;
GRANT EXECUTE ON FUNCTION admin_create_internal_account(uuid, text, text, text, text, timestamptz, text) TO hosting_app;
GRANT EXECUTE ON FUNCTION admin_update_internal_account(uuid, boolean, timestamptz, boolean, boolean, boolean, text) TO hosting_app;
GRANT EXECUTE ON FUNCTION admin_reset_internal_account_password(uuid, text) TO hosting_app;
