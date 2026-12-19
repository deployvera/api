-- 245 — Otomatik destek yanıtı kendini yapay zekâ asistanı olarak gösterir (kurucu/insan adıyla değil).
-- db/241'deki support_auto_reply_post'un tek farkı author_name. Geri almak: db/241'deki tanımı yeniden uygulayın.
-- Eski mesajlar değişmez; yalnız bundan sonra yazılanlar yeni adı taşır.

CREATE OR REPLACE FUNCTION support_auto_reply_post(
    p_message_id uuid, p_body text, p_status text, p_class text, p_set_waiting boolean, p_reason text
)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
#variable_conflict use_column
DECLARE
    v_ticket uuid;
    v_admin uuid;
    v_reply uuid;
    v_created timestamptz;
    v_skip text;
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'SUPPORT_AUTO_REPLY_SERVER_ONLY'; END IF;
    IF p_status NOT IN ('REPLIED', 'ESCALATED') THEN RAISE EXCEPTION 'geçersiz otomatik yanıt durumu'; END IF;
    SELECT a.ticket_id INTO v_ticket FROM ticket_auto_replies a
    WHERE a.message_id = p_message_id AND a.status = 'CLAIMED' FOR UPDATE;
    IF NOT FOUND THEN RETURN false; END IF;
    PERFORM 1 FROM tickets t WHERE t.id = v_ticket AND t.status = 'WAITING_SUPPORT' FOR UPDATE;
    IF NOT FOUND THEN v_skip := 'TICKET_CHANGED'; END IF;
    IF v_skip IS NULL AND EXISTS (SELECT 1 FROM ticket_messages s
        WHERE s.ticket_id = v_ticket AND s.sender_role = 'SUPPORT' AND NOT s.is_auto_reply) THEN v_skip := 'HUMAN_REPLIED'; END IF;
    IF v_skip IS NULL THEN
        SELECT tm.created_at INTO v_created FROM ticket_messages tm WHERE tm.id = p_message_id;
        IF EXISTS (SELECT 1 FROM ticket_messages n WHERE n.ticket_id = v_ticket AND n.sender_role = 'CUSTOMER' AND n.created_at > v_created) THEN
            v_skip := 'NEWER_MESSAGE';
        END IF;
    END IF;
    IF v_skip IS NULL THEN
        SELECT u.id INTO v_admin FROM users u WHERE u.role = 'admin' ORDER BY u.created_at LIMIT 1;
        IF NOT FOUND THEN v_skip := 'NO_ADMIN'; END IF;
    END IF;
    IF v_skip IS NOT NULL THEN
        UPDATE ticket_auto_replies a SET status = 'SKIPPED', reason = v_skip, finished_at = now() WHERE a.message_id = p_message_id;
        RETURN false;
    END IF;
    INSERT INTO ticket_messages (ticket_id, sender_id, sender_role, author_name, body, is_auto_reply)
    VALUES (v_ticket, v_admin, 'SUPPORT', 'DeployVera AI Asistanı (otomatik yanıt)', p_body, true)
    RETURNING id INTO v_reply;
    UPDATE tickets t
    SET status = CASE WHEN p_set_waiting THEN 'WAITING_CUSTOMER' ELSE t.status END, updated_at = now()
    WHERE t.id = v_ticket;
    UPDATE ticket_auto_replies a
    SET status = p_status, triage_class = p_class, reason = left(p_reason, 200), reply_message_id = v_reply, finished_at = now()
    WHERE a.message_id = p_message_id;
    RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION support_auto_reply_post(uuid, text, text, text, boolean, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION support_auto_reply_post(uuid, text, text, text, boolean, text) TO hosting_app;
