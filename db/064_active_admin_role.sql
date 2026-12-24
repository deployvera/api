-- Askıya alınmış veya yasaklanmış bir yönetici, daha önce üretilmiş access
-- tokenıyla yönetim rolünü kullanamamalı. HTTP katmanı rolü her istekte bu
-- fonksiyondan okuduğu için durum değişikliği anında etkili olur.
CREATE OR REPLACE FUNCTION auth_user_role(p_user_id uuid)
RETURNS text
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT u.role::text
    FROM users u
    WHERE u.id = p_user_id
      AND u.status = 'ACTIVE';
$$;

REVOKE ALL ON FUNCTION auth_user_role(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth_user_role(uuid) TO hosting_app;
