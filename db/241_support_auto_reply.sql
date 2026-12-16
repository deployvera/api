-- 241 — Destek talepleri için otomatik ilk yanıt (src/lib/support-auto-reply).
--
-- Yalnız sunucu çağırır (kullanıcı bağlamı varsa reddedilir). Her müşteri mesajı için en çok bir kayıt
-- (ticket_auto_replies.message_id birincil anahtar) açılır: aynı mesaja ikinci yanıt gitmez. Mesajı bir
-- yönetici (insan) yanıtladıysa ya da talep artık WAITING_SUPPORT değilse bot hiçbir şey yazmaz.

ALTER TABLE ticket_messages ADD COLUMN IF NOT EXISTS is_auto_reply boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS ticket_auto_replies (
    message_id       uuid PRIMARY KEY REFERENCES ticket_messages(id) ON DELETE CASCADE,
    ticket_id        uuid NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
    user_id          uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    status           text NOT NULL DEFAULT 'CLAIMED',
    triage_class     text,
    reason           text,
    reply_message_id uuid REFERENCES ticket_messages(id) ON DELETE SET NULL,
    created_at       timestamptz NOT NULL DEFAULT now(),
    finished_at      timestamptz,
    CONSTRAINT ticket_auto_replies_status_check CHECK (status IN ('CLAIMED', 'REPLIED', 'ESCALATED', 'SKIPPED', 'FAILED'))
);
CREATE INDEX IF NOT EXISTS ticket_auto_replies_user_created_idx ON ticket_auto_replies (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ticket_auto_replies_ticket_idx ON ticket_auto_replies (ticket_id);

-- Politika yok: uygulama rolü tabloyu doğrudan okuyamaz/yazamaz; yalnız aşağıdaki SECURITY DEFINER fonksiyonlar.
ALTER TABLE ticket_auto_replies ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON ticket_auto_replies FROM PUBLIC;

-- Sahiplenme: bekleyen, en güncel müşteri mesajlarını tek seferlik kaydeder. Atlananlar nedeniyle SKIPPED yazılır.
CREATE OR REPLACE FUNCTION support_auto_reply_claim(
    p_limit integer, p_min_age_seconds integer, p_max_age_minutes integer, p_max_per_day integer, p_since timestamptz
)
RETURNS TABLE (claimed_message_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
#variable_conflict use_column
DECLARE
    r record;
    v_done integer;
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'SUPPORT_AUTO_REPLY_SERVER_ONLY'; END IF;
    -- Sahiplenip çöken (süreç öldü) kayıtlar sonsuza dek CLAIMED kalmasın.
    UPDATE ticket_auto_replies a SET status = 'FAILED', reason = 'STALE_CLAIM', finished_at = now()
    WHERE a.status = 'CLAIMED' AND a.created_at < now() - interval '10 minutes';
    FOR r IN
        SELECT tm.id AS mid, tm.ticket_id AS tid, t.user_id AS uid
        FROM ticket_messages tm
        JOIN tickets t ON t.id = tm.ticket_id
        WHERE tm.sender_role = 'CUSTOMER'
          AND t.status = 'WAITING_SUPPORT'
          -- MCP geri bildirim kayıtları destek talebi değildir.
          AND t.source IS DISTINCT FROM 'MCP'
          -- Yalnız özellik açıldıktan sonra AÇILAN talepler: eski taleplere (ve onlara gelen yanıtlara) dokunulmaz.
          AND t.created_at >= p_since
          AND tm.created_at <= now() - make_interval(secs => p_min_age_seconds)
          -- Eski talepler (ve bu özellik açılmadan önceki mesajlar) yaş sınırıyla dışarıda kalır.
          AND tm.created_at >= now() - make_interval(mins => p_max_age_minutes)
          AND NOT EXISTS (SELECT 1 FROM ticket_auto_replies a WHERE a.message_id = tm.id)
          -- Yalnız talebin son müşteri mesajı yanıtlanır.
          AND NOT EXISTS (SELECT 1 FROM ticket_messages n
                          WHERE n.ticket_id = tm.ticket_id AND n.sender_role = 'CUSTOMER' AND n.created_at > tm.created_at)
          -- Bir insan yönetici yazdıysa bot bir daha karışmaz.
          AND NOT EXISTS (SELECT 1 FROM ticket_messages s
                          WHERE s.ticket_id = tm.ticket_id AND s.sender_role = 'SUPPORT' AND NOT s.is_auto_reply)
        ORDER BY tm.created_at
        LIMIT GREATEST(p_limit, 1)
        FOR UPDATE OF t SKIP LOCKED
    LOOP
        -- Müşteri başına günlük üst sınır ve talep başına üst sınır (bot–müşteri döngüsü olmasın).
        IF (SELECT count(*) FROM ticket_auto_replies a
            WHERE a.user_id = r.uid AND a.created_at > now() - interval '24 hours'
              -- Ücretli model çağrısı yapılan her kayıt sayılır (başarısız/atlanan dahil); yalnız sınır atlamaları sayılmaz.
              AND COALESCE(a.reason, '') NOT IN ('RATE_LIMIT', 'TICKET_LIMIT')) >= p_max_per_day THEN
            INSERT INTO ticket_auto_replies (message_id, ticket_id, user_id, status, reason, finished_at)
            VALUES (r.mid, r.tid, r.uid, 'SKIPPED', 'RATE_LIMIT', now()) ON CONFLICT ON CONSTRAINT ticket_auto_replies_pkey DO NOTHING;
            CONTINUE;
        END IF;
        IF EXISTS (SELECT 1 FROM ticket_auto_replies a WHERE a.ticket_id = r.tid AND a.status = 'ESCALATED')
           OR (SELECT count(*) FROM ticket_auto_replies a WHERE a.ticket_id = r.tid AND a.status IN ('REPLIED', 'ESCALATED')) >= 3 THEN
            INSERT INTO ticket_auto_replies (message_id, ticket_id, user_id, status, reason, finished_at)
            VALUES (r.mid, r.tid, r.uid, 'SKIPPED', 'TICKET_LIMIT', now()) ON CONFLICT ON CONSTRAINT ticket_auto_replies_pkey DO NOTHING;
            CONTINUE;
        END IF;
        INSERT INTO ticket_auto_replies (message_id, ticket_id, user_id)
        VALUES (r.mid, r.tid, r.uid) ON CONFLICT ON CONSTRAINT ticket_auto_replies_pkey DO NOTHING;
        GET DIAGNOSTICS v_done = ROW_COUNT;
        IF v_done = 1 THEN
            claimed_message_id := r.mid;
            RETURN NEXT;
        END IF;
    END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION support_auto_reply_context(p_message_id uuid)
RETURNS TABLE (
    message_id uuid, ticket_id uuid, ticket_number bigint, ticket_created_at timestamptz, department text,
    priority text, subject text, user_id uuid, user_email text, user_name text, user_language text, body text
)
LANGUAGE plpgsql SECURITY DEFINER STABLE SET search_path = public, pg_temp AS $$
#variable_conflict use_column
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'SUPPORT_AUTO_REPLY_SERVER_ONLY'; END IF;
    RETURN QUERY
    SELECT tm.id, t.id, t.number, t.created_at, t.department, t.priority, t.subject, u.id, u.email::text,
           NULLIF(TRIM(u.name), '')::text, u.preferred_language::text, tm.body
    FROM ticket_messages tm
    JOIN tickets t ON t.id = tm.ticket_id
    JOIN users u ON u.id = t.user_id
    WHERE tm.id = p_message_id AND tm.sender_role = 'CUSTOMER';
END;
$$;

-- Üslup kaynağı: insan yöneticinin son yanıtları ve yanıtladığı müşteri mesajı (bot yanıtları hariç).
CREATE OR REPLACE FUNCTION support_auto_reply_style_examples(p_limit integer)
RETURNS TABLE (customer_body text, reply_body text)
LANGUAGE plpgsql SECURITY DEFINER STABLE SET search_path = public, pg_temp AS $$
#variable_conflict use_column
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'SUPPORT_AUTO_REPLY_SERVER_ONLY'; END IF;
    RETURN QUERY
    SELECT cm.body, s.body
    FROM ticket_messages s
    JOIN LATERAL (
        SELECT c.body FROM ticket_messages c
        WHERE c.ticket_id = s.ticket_id AND c.sender_role = 'CUSTOMER' AND c.created_at < s.created_at
        ORDER BY c.created_at DESC LIMIT 1
    ) cm ON true
    WHERE s.sender_role = 'SUPPORT' AND NOT s.is_auto_reply
    ORDER BY s.created_at DESC
    LIMIT LEAST(GREATEST(p_limit, 1), 30);
END;
$$;

CREATE OR REPLACE FUNCTION support_auto_reply_finish(p_message_id uuid, p_status text, p_class text, p_reason text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
#variable_conflict use_column
DECLARE v_rows integer;
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'SUPPORT_AUTO_REPLY_SERVER_ONLY'; END IF;
    UPDATE ticket_auto_replies a
    SET status = p_status, triage_class = p_class, reason = left(p_reason, 200), finished_at = now()
    WHERE a.message_id = p_message_id AND a.status = 'CLAIMED';
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    RETURN v_rows = 1;
END;
$$;

-- Yanıtı yazar. Kilit altında yeniden doğrular: talep hâlâ WAITING_SUPPORT, insan yanıtı yok, yeni müşteri mesajı yok.
-- p_set_waiting=false (teknik devir): talep yönetici kuyruğunda WAITING_SUPPORT kalır.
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
    VALUES (v_ticket, v_admin, 'SUPPORT', 'DeployVera Destek (otomatik yanıt)', p_body, true)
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

REVOKE ALL ON FUNCTION support_auto_reply_claim(integer, integer, integer, integer, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION support_auto_reply_context(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION support_auto_reply_style_examples(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION support_auto_reply_finish(uuid, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION support_auto_reply_post(uuid, text, text, text, boolean, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION support_auto_reply_claim(integer, integer, integer, integer, timestamptz) TO hosting_app;
GRANT EXECUTE ON FUNCTION support_auto_reply_context(uuid) TO hosting_app;
GRANT EXECUTE ON FUNCTION support_auto_reply_style_examples(integer) TO hosting_app;
GRANT EXECUTE ON FUNCTION support_auto_reply_finish(uuid, text, text, text) TO hosting_app;
GRANT EXECUTE ON FUNCTION support_auto_reply_post(uuid, text, text, text, boolean, text) TO hosting_app;
