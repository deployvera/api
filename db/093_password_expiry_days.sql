-- Kullanıcı varsayılan 30 günlük yenileme süresini en fazla 120 güne çıkarabilir.
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS password_expiry_days integer NOT NULL DEFAULT 30;

ALTER TABLE users
  DROP CONSTRAINT IF EXISTS users_password_expiry_days_range;
ALTER TABLE users
  ADD CONSTRAINT users_password_expiry_days_range
  CHECK (password_expiry_days BETWEEN 30 AND 120);

DROP FUNCTION IF EXISTS auth_password_state(uuid);

CREATE FUNCTION auth_password_state(p_user_id uuid)
RETURNS TABLE (
    password_changed_at timestamptz,
    must_change_password boolean,
    password_expiry_enabled boolean,
    password_expiry_days integer
)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT u.password_changed_at, u.must_change_password, u.password_expiry_enabled, u.password_expiry_days
    FROM users u WHERE u.id = p_user_id;
$$;

DROP FUNCTION IF EXISTS auth_set_expiry_policy(uuid, boolean);

CREATE OR REPLACE FUNCTION auth_set_expiry_policy(p_user_id uuid, p_enabled boolean, p_days integer DEFAULT 30)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    UPDATE users
    SET password_expiry_enabled = p_enabled,
        password_expiry_days = LEAST(120, GREATEST(30, COALESCE(p_days, 30))),
        updated_at = NOW()
    WHERE id = p_user_id;
$$;

REVOKE ALL ON FUNCTION auth_password_state(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth_set_expiry_policy(uuid, boolean, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth_password_state(uuid) TO hosting_app;
GRANT EXECUTE ON FUNCTION auth_set_expiry_policy(uuid, boolean, integer) TO hosting_app;
