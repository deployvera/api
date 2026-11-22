-- 179 — MCP yapay zekâ geri bildirimi: destek talebinden ayrı etiketlenir, tekilleştirilir, hız sınırlıdır.
--
-- Mevcut `tickets` şeması korunur (numara, durum, RLS). Yalnız kaynak/etiket/geri bildirim alanları eklenir.
-- Yazım tek SECURITY DEFINER yolundan geçer (mcp_feedback_create): sahiplik oturumdan gelir, aynı kullanıcı+özet
-- için 24 saat içinde yeni talep açılmaz (idempotency), kullanıcı başına saatlik/günlük sınır DB tarafında da uygulanır
-- ve her sonuç mcp_feedback_events denetim tablosuna yazılır. Uygulama rolünün denetim tablosuna doğrudan erişimi yoktur.
-- Geri alma: ALTER TABLE tickets DROP COLUMN source, labels, feedback_*; DROP TABLE mcp_feedback_events; fonksiyonları eski 036 haline döndür.

ALTER TABLE tickets
    ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'CUSTOMER',
    ADD COLUMN IF NOT EXISTS labels text[] NOT NULL DEFAULT '{}',
    ADD COLUMN IF NOT EXISTS feedback_kind text,
    ADD COLUMN IF NOT EXISTS feedback_severity text,
    ADD COLUMN IF NOT EXISTS feedback_tool text,
    ADD COLUMN IF NOT EXISTS feedback_error_code text,
    ADD COLUMN IF NOT EXISTS feedback_client text,
    ADD COLUMN IF NOT EXISTS feedback_follow_up boolean,
    ADD COLUMN IF NOT EXISTS feedback_hash text;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'tickets_source_check') THEN
        ALTER TABLE tickets ADD CONSTRAINT tickets_source_check CHECK (source IN ('CUSTOMER', 'MCP'));
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'tickets_feedback_kind_check') THEN
        ALTER TABLE tickets ADD CONSTRAINT tickets_feedback_kind_check
            CHECK (feedback_kind IS NULL OR feedback_kind IN ('bug', 'friction', 'suggestion', 'docs_gap', 'feature_request', 'praise'));
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'tickets_feedback_severity_check') THEN
        ALTER TABLE tickets ADD CONSTRAINT tickets_feedback_severity_check
            CHECK (feedback_severity IS NULL OR feedback_severity IN ('low', 'medium', 'high'));
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS tickets_source_updated_idx ON tickets (source, updated_at DESC) WHERE source <> 'CUSTOMER';
CREATE INDEX IF NOT EXISTS tickets_feedback_hash_idx ON tickets (user_id, feedback_hash, created_at DESC) WHERE feedback_hash IS NOT NULL;

CREATE TABLE IF NOT EXISTS mcp_feedback_events (
    id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    outcome    text NOT NULL CHECK (outcome IN ('CREATED', 'DUPLICATE', 'RATE_LIMITED')),
    kind       text,
    severity   text,
    ticket_id  uuid REFERENCES tickets(id) ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS mcp_feedback_events_user_idx ON mcp_feedback_events (user_id, created_at DESC);
ALTER TABLE mcp_feedback_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON mcp_feedback_events FROM PUBLIC;

CREATE OR REPLACE FUNCTION mcp_feedback_create(
    p_user_id uuid, p_kind text, p_severity text, p_subject text, p_body text,
    p_tool text, p_error_code text, p_client text, p_follow_up boolean, p_hash text,
    p_deployment_id uuid DEFAULT NULL
)
RETURNS TABLE (ticket_id uuid, duplicate boolean)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_existing uuid;
    v_hour integer;
    v_day integer;
    v_id uuid;
    v_service uuid;
    v_author text;
BEGIN
    IF p_user_id IS DISTINCT FROM app_current_user_id() THEN
        RAISE EXCEPTION 'ticket sahibi oturumla uyuşmuyor';
    END IF;
    IF p_kind NOT IN ('bug', 'friction', 'suggestion', 'docs_gap', 'feature_request', 'praise')
       OR p_severity NOT IN ('low', 'medium', 'high') THEN
        RAISE EXCEPTION 'geçersiz geri bildirim türü';
    END IF;

    PERFORM pg_advisory_xact_lock(hashtextextended('mcp_feedback:' || p_user_id::text, 0));

    SELECT t.id INTO v_existing FROM tickets t
    WHERE t.user_id = p_user_id AND t.feedback_hash = p_hash AND t.created_at > now() - interval '24 hours'
    ORDER BY t.created_at DESC LIMIT 1;
    IF v_existing IS NOT NULL THEN
        INSERT INTO mcp_feedback_events (user_id, outcome, kind, severity, ticket_id)
        VALUES (p_user_id, 'DUPLICATE', p_kind, p_severity, v_existing);
        RETURN QUERY SELECT v_existing, true;
        RETURN;
    END IF;

    SELECT count(*) FILTER (WHERE created_at > now() - interval '1 hour'),
           count(*) FILTER (WHERE created_at > now() - interval '24 hours')
      INTO v_hour, v_day
    FROM mcp_feedback_events WHERE user_id = p_user_id AND outcome = 'CREATED';
    IF v_hour >= 5 OR v_day >= 20 THEN
        INSERT INTO mcp_feedback_events (user_id, outcome, kind, severity) VALUES (p_user_id, 'RATE_LIMITED', p_kind, p_severity);
        -- Raise yerine NULL döner: istisna işlemi geri alıp RATE_LIMITED denetim satırını silerdi.
        RETURN QUERY SELECT NULL::uuid, false;
        RETURN;
    END IF;

    IF p_deployment_id IS NOT NULL THEN
        SELECT d.service_id INTO v_service FROM deployments d
        JOIN services s ON s.id = d.service_id
        WHERE d.id = p_deployment_id AND d.user_id = p_user_id AND s.user_id = p_user_id;
        IF v_service IS NULL THEN
            RAISE EXCEPTION 'dağıtım bu hesaba ait değil';
        END IF;
    END IF;

    SELECT COALESCE(NULLIF(TRIM(CONCAT_WS(' ', u.name, u.surname)), ''), 'Müşteri')
      INTO v_author FROM users u WHERE u.id = p_user_id;

    INSERT INTO tickets (user_id, department, priority, subject, service_id, deployment_id,
                         source, labels, feedback_kind, feedback_severity, feedback_tool,
                         feedback_error_code, feedback_client, feedback_follow_up, feedback_hash)
    VALUES (p_user_id, 'TECHNICAL', CASE p_severity WHEN 'high' THEN 'HIGH' WHEN 'low' THEN 'LOW' ELSE 'NORMAL' END,
            p_subject, v_service, p_deployment_id,
            'MCP', ARRAY['mcp-feedback', 'kind:' || p_kind, 'severity:' || p_severity],
            p_kind, p_severity, p_tool, p_error_code, p_client, p_follow_up, p_hash)
    RETURNING id INTO v_id;

    INSERT INTO ticket_messages (ticket_id, sender_id, sender_role, author_name, body)
    VALUES (v_id, p_user_id, 'CUSTOMER', v_author, p_body);

    INSERT INTO mcp_feedback_events (user_id, outcome, kind, severity, ticket_id)
    VALUES (p_user_id, 'CREATED', p_kind, p_severity, v_id);
    DELETE FROM mcp_feedback_events WHERE created_at < now() - interval '90 days';

    RETURN QUERY SELECT v_id, false;
END;
$$;

REVOKE ALL ON FUNCTION mcp_feedback_create(uuid, text, text, text, text, text, text, text, boolean, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mcp_feedback_create(uuid, text, text, text, text, text, text, text, boolean, text, uuid) TO hosting_app;

-- Yönetici okuması: kaynak, etiketler ve geri bildirim alanları eklendi (036 sütunları aynen korunur).
DROP FUNCTION IF EXISTS admin_list_tickets(text, integer);
CREATE FUNCTION admin_list_tickets(p_status text DEFAULT NULL, p_limit integer DEFAULT 100)
RETURNS TABLE (
    id uuid, number bigint, user_id uuid, user_email text, user_name text,
    department text, priority text, subject text, status text,
    service_id uuid, service_label text, deployment_id uuid, deployment_name text,
    created_at timestamptz, updated_at timestamptz, message_count bigint,
    source text, labels text[], feedback_kind text, feedback_severity text,
    feedback_tool text, feedback_error_code text, feedback_client text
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
           t.feedback_tool, t.feedback_error_code, t.feedback_client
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
    feedback_tool text, feedback_error_code text, feedback_client text, feedback_follow_up boolean
)
LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public, pg_temp
AS $$
    SELECT t.id, t.number, t.user_id, u.email::text,
           NULLIF(TRIM(CONCAT_WS(' ', u.name, u.surname)), '')::text,
           t.department, t.priority, t.subject, t.status,
           t.service_id, s.label::text, t.deployment_id, d.name::text,
           t.created_at, t.updated_at,
           t.source, t.labels, t.feedback_kind, t.feedback_severity,
           t.feedback_tool, t.feedback_error_code, t.feedback_client, t.feedback_follow_up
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
