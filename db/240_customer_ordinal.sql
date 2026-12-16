-- Yeni doğrulanan hesabın kaçıncı müşteri olduğu (yönetici bildirim maili için).
-- Sayılan: e-postasını doğrulamış, yöneticinin açmadığı (dahili olmayan) 'user' rolündeki hesaplar, kayıt sırasıyla.
CREATE OR REPLACE FUNCTION customer_ordinal(p_user_id uuid)
 RETURNS bigint
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $$
  SELECT CASE WHEN t.role = 'user' AND t.created_by_admin_id IS NULL THEN (
    SELECT count(*) FROM users u
    WHERE u.role = 'user' AND u.email_verified IS TRUE AND u.created_by_admin_id IS NULL
      AND (u.created_at, u.id) <= (t.created_at, t.id)
  ) END
  FROM users t WHERE t.id = p_user_id
$$;

REVOKE ALL ON FUNCTION customer_ordinal(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION customer_ordinal(uuid) TO hosting_app;
