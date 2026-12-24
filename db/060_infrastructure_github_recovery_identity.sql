-- Kontrol düzlemi depoları özel olabilir. Repo sahibinin zaten OAuth ile
-- bağladığı hesabın yalnız kullanıcı kimliğini döndürür; jeton/sırlar bu
-- SECURITY DEFINER sınırından çıkmaz.
CREATE OR REPLACE FUNCTION github_infrastructure_recovery_user(p_login TEXT)
RETURNS UUID
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT user_id
    FROM github_connections
    WHERE lower(github_login) = lower(p_login)
    ORDER BY updated_at DESC
    LIMIT 1
$$;

REVOKE ALL ON FUNCTION github_infrastructure_recovery_user(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION github_infrastructure_recovery_user(TEXT) TO hosting_app;
