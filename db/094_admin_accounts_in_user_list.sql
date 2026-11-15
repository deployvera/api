CREATE OR REPLACE FUNCTION admin_list_users(
    p_limit integer DEFAULT 50, p_offset integer DEFAULT 0,
    p_search text DEFAULT NULL, p_scope text DEFAULT 'VERIFIED'
)
RETURNS TABLE (
    id uuid, email text, name text, surname text, role text, status text,
    email_verified boolean, phone_verified boolean,
    created_at timestamptz, service_count bigint, github_login text
)
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public, pg_temp AS $$
    SELECT u.id, u.email::text, u.name::text, u.surname::text, u.role::text,
           u.status::text, u.email_verified, u.phone_verified, u.created_at,
           (SELECT count(*) FROM services s WHERE s.user_id = u.id), gh.github_login::text
    FROM users u LEFT JOIN github_connections gh ON gh.user_id = u.id
    WHERE (
      upper(COALESCE(p_scope, 'VERIFIED')) = 'ALL'
      OR (upper(COALESCE(p_scope, 'VERIFIED')) = 'PENDING' AND u.role = 'user'
          AND u.status = 'PENDING_VERIFICATION' AND u.email_verified IS FALSE)
      OR (upper(COALESCE(p_scope, 'VERIFIED')) = 'VERIFIED' AND u.status <> 'DELETED'
          AND (u.role = 'admin' OR u.email_verified IS TRUE))
    ) AND (p_search IS NULL OR u.email ILIKE '%' || p_search || '%'
      OR coalesce(u.name, '') ILIKE '%' || p_search || '%'
      OR coalesce(u.surname, '') ILIKE '%' || p_search || '%'
      OR coalesce(gh.github_login, '') ILIKE '%' || p_search || '%')
    ORDER BY (u.role = 'admin') DESC, u.created_at DESC
    LIMIT greatest(1, least(p_limit, 200)) OFFSET greatest(0, p_offset);
$$;
REVOKE ALL ON FUNCTION admin_list_users(integer, integer, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_list_users(integer, integer, text, text) TO hosting_app;
