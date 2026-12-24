CREATE OR REPLACE FUNCTION admin_list_activity_page(p_limit integer DEFAULT 200, p_exclude_actor uuid DEFAULT NULL, p_offset integer DEFAULT 0, p_source text DEFAULT NULL, p_success boolean DEFAULT NULL, p_search text DEFAULT NULL)
RETURNS TABLE (
    id uuid,
    actor_id uuid,
    actor_email text,
    actor_role text,
    source text,
    action text,
    target_type text,
    target_id text,
    detail jsonb,
    success boolean,
    ip text,
    user_agent text,
    created_at timestamptz
)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT feed.id, feed.actor_id, feed.actor_email, feed.actor_role,
           feed.source, feed.action, feed.target_type, feed.target_id,
           feed.detail, feed.success, feed.ip, feed.user_agent, feed.created_at
    FROM (
        SELECT e.id, e.user_id AS actor_id, e.actor_email, e.actor_role,
               'USER'::text AS source, e.action, e.target_type, e.target_id,
               jsonb_build_object(
                   'method', e.method,
                   'route', e.route,
                   'httpStatus', e.http_status
               ) AS detail,
               e.success, e.ip, e.user_agent, e.created_at
        FROM user_activity_events e

        UNION ALL

        SELECT l.id, l.user_id AS actor_id, l.email AS actor_email,
               'user'::text AS actor_role, 'LOGIN'::text AS source,
               CASE WHEN l.success THEN 'LOGIN_SUCCESS' ELSE 'LOGIN_FAILED' END AS action,
               'user'::text AS target_type, l.user_id::text AS target_id,
               jsonb_strip_nulls(jsonb_build_object('reason', l.reason)) AS detail,
               l.success, l.ip, l.user_agent, l.created_at
        FROM login_events l

        UNION ALL

        SELECT a.id, a.admin_id AS actor_id, u.email::text AS actor_email,
               'admin'::text AS actor_role, 'ADMIN'::text AS source,
               a.action, a.target_type, a.target_id,
               CASE WHEN a.action = 'INVOICE_TRANSFER_APPROVE'
                    THEN coalesce(a.detail, '{}'::jsonb) - 'reference' - 'transferDescription'
                    ELSE a.detail END AS detail,
               CASE WHEN a.detail->>'success' = 'false' THEN false ELSE true END AS success,
               a.ip, NULL::text AS user_agent, a.created_at
        FROM admin_audit a
        JOIN users u ON u.id = a.admin_id
    ) AS feed
    WHERE (p_exclude_actor IS NULL OR feed.actor_id IS DISTINCT FROM p_exclude_actor)
      AND NOT (feed.source='USER' AND feed.action='DEPLOYMENT_SYNC' AND feed.success IS TRUE)
      AND (p_source IS NULL OR feed.source=p_source)
      AND (p_success IS NULL OR feed.success=p_success)
      AND (coalesce(trim(p_search),'')='' OR position(lower(left(trim(p_search),200)) in
        lower(concat_ws(' ',feed.actor_email,feed.action,feed.target_type,feed.target_id,feed.ip,feed.detail::text)))>0)
    ORDER BY feed.created_at DESC, feed.id DESC
    LIMIT greatest(1, least(p_limit, 501)) OFFSET greatest(0, p_offset);
$$;

REVOKE ALL ON FUNCTION admin_list_activity_page(integer, uuid, integer, text, boolean, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_list_activity_page(integer, uuid, integer, text, boolean, text) TO hosting_app;
