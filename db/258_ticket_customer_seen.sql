-- 258 — Destek talebinde "müşteri yanıtı gördü mü" bilgisi (yalnız yönetici görür).
--
-- Tek yönlü: müşteri uçları bu sütunu dönmez (src/lib/tickets.js customerView ile ayıklanır),
-- müşteri destek ekibinin mesajı ne zaman okuduğunu bilmez. Sütun eklemeli ve null'dır;
-- API yalnız kendisi dağıtılırsa da güvenlidir (yazan fonksiyon yoksa kayıt sessizce atlanır).
--
-- Geri almak: DROP FUNCTION ticket_mark_customer_seen(uuid); admin_* fonksiyonlarını 179'daki
-- tanımlarıyla yeniden oluştur; ALTER TABLE tickets DROP COLUMN customer_last_seen_at.

ALTER TABLE tickets ADD COLUMN IF NOT EXISTS customer_last_seen_at timestamptz;

-- Yalnız talebin sahibi (oturum bağlamı) ve yalnız ileri doğru günceller.
CREATE OR REPLACE FUNCTION ticket_mark_customer_seen(p_ticket_id uuid)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    UPDATE tickets
       SET customer_last_seen_at = GREATEST(COALESCE(customer_last_seen_at, '-infinity'), now())
     WHERE id = p_ticket_id AND user_id = app_current_user_id();
$$;
REVOKE ALL ON FUNCTION ticket_mark_customer_seen(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ticket_mark_customer_seen(uuid) TO hosting_app;

DROP FUNCTION IF EXISTS admin_list_tickets(text, integer);
CREATE FUNCTION admin_list_tickets(p_status text DEFAULT NULL, p_limit integer DEFAULT 100)
RETURNS TABLE (
    id uuid, number bigint, user_id uuid, user_email text, user_name text,
    department text, priority text, subject text, status text,
    service_id uuid, service_label text, deployment_id uuid, deployment_name text,
    created_at timestamptz, updated_at timestamptz, message_count bigint,
    source text, labels text[], feedback_kind text, feedback_severity text,
    feedback_tool text, feedback_error_code text, feedback_client text,
    customer_last_seen_at timestamptz
)
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public, pg_temp
AS $$
    SELECT t.id, t.number, t.user_id, u.email::text,
           NULLIF(TRIM(CONCAT_WS(' ', u.name, u.surname)), '')::text,
           t.department, t.priority, t.subject, t.status,
           t.service_id, s.label::text, t.deployment_id, d.name::text,
           t.created_at, t.updated_at,
           (SELECT count(*) FROM ticket_messages tm WHERE tm.ticket_id = t.id),
           t.source, t.labels, t.feedback_kind, t.feedback_severity,
           t.feedback_tool, t.feedback_error_code, t.feedback_client,
           t.customer_last_seen_at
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
    created_at timestamptz, updated_at timestamptz,
    source text, labels text[], feedback_kind text, feedback_severity text,
    feedback_tool text, feedback_error_code text, feedback_client text, feedback_follow_up boolean,
    customer_last_seen_at timestamptz
)
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public, pg_temp
AS $$
    SELECT t.id, t.number, t.user_id, u.email::text,
           NULLIF(TRIM(CONCAT_WS(' ', u.name, u.surname)), '')::text,
           t.department, t.priority, t.subject, t.status,
           t.service_id, s.label::text, t.deployment_id, d.name::text,
           t.created_at, t.updated_at,
           t.source, t.labels, t.feedback_kind, t.feedback_severity,
           t.feedback_tool, t.feedback_error_code, t.feedback_client, t.feedback_follow_up,
           t.customer_last_seen_at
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
