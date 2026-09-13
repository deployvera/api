-- 034 — Destek ekibi, talebin bağlı olduğu kaynak bağlamını da görür.

DROP FUNCTION IF EXISTS admin_list_tickets(text, integer);
CREATE FUNCTION admin_list_tickets(p_status text DEFAULT NULL, p_limit integer DEFAULT 100)
RETURNS TABLE (
    id uuid, number bigint, user_id uuid, user_email text, user_name text,
    department text, priority text, subject text, status text,
    service_id uuid, service_label text, deployment_id uuid, deployment_name text,
    created_at timestamptz, updated_at timestamptz, message_count bigint
)
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public, pg_temp
AS $$
    SELECT t.id, t.number, t.user_id, u.email::text,
           NULLIF(TRIM(CONCAT_WS(' ', u.name, u.surname)), '')::text,
           t.department, t.priority, t.subject, t.status,
           t.service_id, s.label::text, t.deployment_id, d.name::text,
           t.created_at, t.updated_at,
           (SELECT count(*) FROM ticket_messages tm WHERE tm.ticket_id = t.id)
    FROM tickets t
    JOIN users u ON u.id = t.user_id
    LEFT JOIN services s ON s.id = t.service_id
    LEFT JOIN deployments d ON d.id = t.deployment_id
    WHERE p_status IS NULL OR t.status = p_status
    ORDER BY CASE WHEN t.status = 'WAITING_SUPPORT' THEN 0 ELSE 1 END, t.updated_at DESC
    LIMIT LEAST(GREATEST(p_limit, 1), 200);
$$;

DROP FUNCTION IF EXISTS admin_get_ticket(uuid);
CREATE FUNCTION admin_get_ticket(p_ticket_id uuid)
RETURNS TABLE (
    id uuid, number bigint, user_id uuid, user_email text, user_name text,
    department text, priority text, subject text, status text,
    service_id uuid, service_label text, deployment_id uuid, deployment_name text,
    created_at timestamptz, updated_at timestamptz
)
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public, pg_temp
AS $$
    SELECT t.id, t.number, t.user_id, u.email::text,
           NULLIF(TRIM(CONCAT_WS(' ', u.name, u.surname)), '')::text,
           t.department, t.priority, t.subject, t.status,
           t.service_id, s.label::text, t.deployment_id, d.name::text,
           t.created_at, t.updated_at
    FROM tickets t
    JOIN users u ON u.id = t.user_id
    LEFT JOIN services s ON s.id = t.service_id
    LEFT JOIN deployments d ON d.id = t.deployment_id
    WHERE t.id = p_ticket_id;
$$;

REVOKE ALL ON FUNCTION admin_list_tickets(text, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION admin_get_ticket(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION admin_list_tickets(text, integer) TO hosting_app;
GRANT EXECUTE ON FUNCTION admin_get_ticket(uuid) TO hosting_app;
