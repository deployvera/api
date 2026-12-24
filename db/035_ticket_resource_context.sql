-- 033 — Destek taleplerini müşterinin kendi hizmeti ve dağıtımıyla bağla.
--
-- İstemcinin gönderdiği UUID'lere güvenilmez. `ticket_create` hem hizmetin
-- hem de dağıtımın oturumdaki kullanıcıya ait olduğunu doğrular; RLS'e ek
-- olarak bu doğrulama SECURITY DEFINER yazım yolunda sahiplik sınırını korur.

ALTER TABLE tickets
    ADD COLUMN IF NOT EXISTS service_id UUID REFERENCES services(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS deployment_id UUID REFERENCES deployments(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS tickets_service_updated_idx
    ON tickets (service_id, updated_at DESC) WHERE service_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS tickets_deployment_updated_idx
    ON tickets (deployment_id, updated_at DESC) WHERE deployment_id IS NOT NULL;

CREATE OR REPLACE FUNCTION ticket_create(
    p_user_id uuid,
    p_department text,
    p_priority text,
    p_subject text,
    p_body text,
    p_service_id uuid DEFAULT NULL,
    p_deployment_id uuid DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_ticket_id uuid;
    v_author text;
    v_deployment_service_id uuid;
BEGIN
    IF p_user_id IS DISTINCT FROM app_current_user_id() THEN
        RAISE EXCEPTION 'ticket sahibi oturumla uyuşmuyor';
    END IF;

    IF p_service_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM services s WHERE s.id = p_service_id AND s.user_id = p_user_id
    ) THEN
        RAISE EXCEPTION 'hizmet bu hesaba ait değil';
    END IF;

    IF p_deployment_id IS NOT NULL THEN
        SELECT d.service_id INTO v_deployment_service_id
        FROM deployments d
        JOIN services s ON s.id = d.service_id
        WHERE d.id = p_deployment_id AND d.user_id = p_user_id AND s.user_id = p_user_id;

        IF v_deployment_service_id IS NULL THEN
            RAISE EXCEPTION 'dağıtım bu hesaba ait değil';
        END IF;
        IF p_service_id IS NULL OR p_service_id IS DISTINCT FROM v_deployment_service_id THEN
            RAISE EXCEPTION 'dağıtım seçilen hizmete ait değil';
        END IF;
    END IF;

    SELECT COALESCE(NULLIF(TRIM(CONCAT_WS(' ', u.name, u.surname)), ''), 'Müşteri')
      INTO v_author FROM users u WHERE u.id = p_user_id;

    INSERT INTO tickets (user_id, department, priority, subject, service_id, deployment_id)
    VALUES (p_user_id, p_department, p_priority, p_subject, p_service_id, p_deployment_id)
    RETURNING id INTO v_ticket_id;

    INSERT INTO ticket_messages (ticket_id, sender_id, sender_role, author_name, body)
    VALUES (v_ticket_id, p_user_id, 'CUSTOMER', v_author, p_body);

    RETURN v_ticket_id;
END;
$$;

REVOKE ALL ON FUNCTION ticket_create(uuid, text, text, text, text, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ticket_create(uuid, text, text, text, text, uuid, uuid) TO hosting_app;
