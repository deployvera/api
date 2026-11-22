-- Kötüye kullanım sinyalleri: denetim kaydı, "kötü niyet / ele geçirilme şüphesi" etiketi,
-- allowlist (false-positive), ücretsiz plan kısıtı. Uygulama rolü tablolara doğrudan erişmez;
-- yalnız aşağıdaki SECURITY DEFINER fonksiyonlarla. Sunucu fonksiyonları app_current_user_id() boşken çalışır,
-- yönetici fonksiyonları yönetici oturumu ister. Kanıt alanı yalnız kural/dosya adı içerir (PII yok).
CREATE TABLE IF NOT EXISTS abuse_signal_events (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    kind text NOT NULL CHECK (kind IN ('REPO', 'RUNTIME', 'PAYMENT', 'SIGNUP', 'OUTBOUND')),
    rule_code text NOT NULL CHECK (rule_code ~ '^[A-Z0-9_]{1,80}$'),
    level text NOT NULL CHECK (level IN ('block', 'quarantine', 'warn')),
    weight integer NOT NULL DEFAULT 0 CHECK (weight BETWEEN 0 AND 100),
    classification text NOT NULL DEFAULT 'UNDETERMINED'
        CHECK (classification IN ('MALICIOUS_SUSPECTED', 'COMPROMISE_SUSPECTED', 'UNDETERMINED')),
    action_taken text NOT NULL DEFAULT 'NONE',
    status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'RELEASED', 'DISMISSED')),
    user_id uuid REFERENCES users(id) ON DELETE SET NULL,
    deployment_id uuid REFERENCES deployments(id) ON DELETE SET NULL,
    evidence jsonb NOT NULL DEFAULT '{}'::jsonb,
    notice_sent_at timestamptz,
    notice_result text,
    created_at timestamptz NOT NULL DEFAULT now(),
    resolved_at timestamptz,
    resolved_by uuid
);
ALTER TABLE abuse_signal_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON abuse_signal_events FROM PUBLIC, hosting_app;

-- Aynı proje+kural için tek açık olay (tekilleştirme); proje dışı olaylarda kullanıcı+kural.
CREATE UNIQUE INDEX IF NOT EXISTS abuse_signal_events_open_dep_uidx
    ON abuse_signal_events (deployment_id, rule_code) WHERE status = 'OPEN' AND deployment_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS abuse_signal_events_open_user_uidx
    ON abuse_signal_events (user_id, rule_code) WHERE status = 'OPEN' AND deployment_id IS NULL AND user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS abuse_signal_events_status_idx ON abuse_signal_events (status, created_at DESC);

CREATE TABLE IF NOT EXISTS abuse_signal_allowlist (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    rule_code text NOT NULL CHECK (rule_code ~ '^[A-Z0-9_]{1,80}$'),
    user_id uuid REFERENCES users(id) ON DELETE CASCADE,
    deployment_id uuid REFERENCES deployments(id) ON DELETE CASCADE,
    reason text,
    created_by uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    CHECK (user_id IS NOT NULL OR deployment_id IS NOT NULL)
);
ALTER TABLE abuse_signal_allowlist ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON abuse_signal_allowlist FROM PUBLIC, hosting_app;
CREATE UNIQUE INDEX IF NOT EXISTS abuse_signal_allowlist_uidx ON abuse_signal_allowlist
    (rule_code, COALESCE(user_id, '00000000-0000-0000-0000-000000000000'::uuid),
     COALESCE(deployment_id, '00000000-0000-0000-0000-000000000000'::uuid));

CREATE OR REPLACE FUNCTION abuse_assert_admin() RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE actor uuid := app_current_user_id();
BEGIN
    IF actor IS NULL OR NOT EXISTS (SELECT 1 FROM users u WHERE u.id = actor AND u.role = 'admin') THEN
        RAISE EXCEPTION 'Administrator required' USING ERRCODE = '42501';
    END IF;
    RETURN actor;
END $$;
REVOKE ALL ON FUNCTION abuse_assert_admin() FROM PUBLIC;

-- Sunucu: olay kaydı. Dönüş: (id, inserted). Açık aynı olay varsa tekrar yazılmaz (e-posta tekrarı olmaz).
CREATE OR REPLACE FUNCTION abuse_signal_record(
    p_kind text, p_rule text, p_level text, p_weight integer, p_classification text,
    p_action text, p_user uuid, p_deployment uuid, p_evidence jsonb
) RETURNS TABLE (event_id uuid, inserted boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE new_id uuid;
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'ABUSE_SIGNAL_SERVER_ONLY'; END IF;
    INSERT INTO abuse_signal_events (kind, rule_code, level, weight, classification, action_taken, user_id, deployment_id, evidence)
    VALUES (p_kind, p_rule, p_level, p_weight, p_classification, left(p_action, 60), p_user, p_deployment, COALESCE(p_evidence, '{}'::jsonb))
    ON CONFLICT DO NOTHING
    RETURNING id INTO new_id;
    IF new_id IS NOT NULL THEN
        IF p_deployment IS NOT NULL AND p_classification <> 'MALICIOUS_SUSPECTED' AND p_level <> 'warn' THEN
            INSERT INTO deployment_security_notices AS n (deployment_id, owner_id, state)
            SELECT d.id, d.user_id, 'CONTAINED' FROM deployments d WHERE d.id = p_deployment
            ON CONFLICT (deployment_id) DO UPDATE SET state = 'CONTAINED', updated_at = now(),
                detected_at = CASE WHEN n.state = 'RESOLVED' THEN now() ELSE n.detected_at END;
        END IF;
        RETURN QUERY SELECT new_id, true;
    ELSE
        RETURN QUERY SELECT e.id, false FROM abuse_signal_events e
        WHERE e.status = 'OPEN' AND e.rule_code = p_rule
          AND ((p_deployment IS NOT NULL AND e.deployment_id = p_deployment)
            OR (p_deployment IS NULL AND e.user_id = p_user AND e.deployment_id IS NULL)) LIMIT 1;
    END IF;
END $$;

-- Sunucu: e-posta bildirimini yalnız bir kez talep et (satır döner -> gönder).
CREATE OR REPLACE FUNCTION abuse_signal_claim_notice(p_event uuid)
RETURNS TABLE (user_email text, user_name text, user_language text, project_name text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE ev abuse_signal_events%ROWTYPE;
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'ABUSE_SIGNAL_SERVER_ONLY'; END IF;
    UPDATE abuse_signal_events SET notice_sent_at = now(), notice_result = 'CLAIMED'
    WHERE id = p_event AND notice_sent_at IS NULL AND user_id IS NOT NULL
    RETURNING * INTO ev;
    IF NOT FOUND THEN RETURN; END IF;
    RETURN QUERY
    SELECT u.email::text, u.name::text,
           COALESCE(NULLIF(lower(trim(u.preferred_language)), ''), 'en')::text,
           COALESCE((SELECT d.name::text FROM deployments d WHERE d.id = ev.deployment_id), '-')
    FROM users u WHERE u.id = ev.user_id AND u.role <> 'admin';
END $$;

CREATE OR REPLACE FUNCTION abuse_signal_set_notice_result(p_event uuid, p_result text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'ABUSE_SIGNAL_SERVER_ONLY'; END IF;
    UPDATE abuse_signal_events SET notice_result = left(p_result, 40) WHERE id = p_event;
END $$;

-- Sunucu: allowlist sorgusu (kullanıcı/proje bazlı kapsam).
CREATE OR REPLACE FUNCTION abuse_signal_allowed_rules(p_user uuid, p_deployment uuid)
RETURNS TABLE (rule_code text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'ABUSE_SIGNAL_SERVER_ONLY'; END IF;
    RETURN QUERY SELECT a.rule_code FROM abuse_signal_allowlist a
    WHERE (a.deployment_id IS NOT NULL AND a.deployment_id = p_deployment)
       OR (a.deployment_id IS NULL AND a.user_id = p_user);
END $$;

-- Sunucu: ücretsiz plan kısıtı var mı (açık SIGNUP olayı, eylem FREE_PLAN_RESTRICTED).
CREATE OR REPLACE FUNCTION abuse_free_plan_restricted(p_user uuid) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
    RETURN EXISTS (SELECT 1 FROM abuse_signal_events e WHERE e.user_id = p_user AND e.kind = 'SIGNUP'
                   AND e.status = 'OPEN' AND e.action_taken = 'FREE_PLAN_RESTRICTED');
END $$;

-- Yönetici: liste (kanıt ve etiket dahil, PII yok: e-posta yalnız hesap bağlamı için).
CREATE OR REPLACE FUNCTION admin_abuse_signal_list(p_status text DEFAULT 'OPEN', p_limit integer DEFAULT 100)
RETURNS TABLE (id uuid, kind text, rule_code text, level text, weight integer, classification text, action_taken text,
               status text, user_id uuid, deployment_id uuid, evidence jsonb, notice_sent_at timestamptz,
               notice_result text, created_at timestamptz, resolved_at timestamptz, deployment_name text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
    PERFORM abuse_assert_admin();
    RETURN QUERY SELECT e.id, e.kind, e.rule_code, e.level, e.weight, e.classification, e.action_taken, e.status,
        e.user_id, e.deployment_id, e.evidence, e.notice_sent_at, e.notice_result, e.created_at, e.resolved_at, d.name::text
    FROM abuse_signal_events e LEFT JOIN deployments d ON d.id = e.deployment_id WHERE (p_status IS NULL OR e.status = p_status)
    ORDER BY e.created_at DESC LIMIT LEAST(GREATEST(COALESCE(p_limit, 100), 1), 500);
END $$;

-- Yönetici: etiket değiştir (kötü niyet <-> ele geçirilme).
CREATE OR REPLACE FUNCTION admin_abuse_signal_classify(p_event uuid, p_classification text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE actor uuid := abuse_assert_admin(); n integer;
BEGIN
    IF p_classification NOT IN ('MALICIOUS_SUSPECTED', 'COMPROMISE_SUSPECTED', 'UNDETERMINED') THEN
        RAISE EXCEPTION 'INVALID_CLASSIFICATION';
    END IF;
    UPDATE abuse_signal_events SET classification = p_classification WHERE id = p_event;
    GET DIAGNOSTICS n = ROW_COUNT;
    IF n > 0 THEN PERFORM admin_log(actor, 'ABUSE_SIGNAL_CLASSIFY', 'abuse_signal', p_event::text, jsonb_build_object('classification', p_classification)); END IF;
    RETURN n > 0;
END $$;

-- Yönetici: tek tıkla serbest bırak (karantinayı kaldır) / yok say; isteğe bağlı allowlist.
CREATE OR REPLACE FUNCTION admin_abuse_signal_resolve(p_event uuid, p_action text, p_allowlist boolean DEFAULT false, p_reason text DEFAULT NULL)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE actor uuid := abuse_assert_admin(); ev abuse_signal_events%ROWTYPE;
BEGIN
    IF p_action NOT IN ('RELEASE', 'DISMISS') THEN RAISE EXCEPTION 'INVALID_ACTION'; END IF;
    SELECT * INTO ev FROM abuse_signal_events WHERE id = p_event AND status = 'OPEN' FOR UPDATE;
    IF NOT FOUND THEN RETURN false; END IF;
    UPDATE abuse_signal_events SET status = CASE p_action WHEN 'RELEASE' THEN 'RELEASED' ELSE 'DISMISSED' END,
        resolved_at = now(), resolved_by = actor WHERE id = p_event;
    IF p_action = 'RELEASE' AND ev.deployment_id IS NOT NULL THEN
        UPDATE deployments SET quarantined_at = NULL, quarantine_reason = NULL, updated_at = now() WHERE id = ev.deployment_id;
        UPDATE deployment_security_notices SET state = 'RESOLVED', updated_at = now() WHERE deployment_id = ev.deployment_id AND state <> 'RESOLVED';
    END IF;
    IF p_allowlist THEN
        INSERT INTO abuse_signal_allowlist (rule_code, user_id, deployment_id, reason, created_by)
        VALUES (ev.rule_code, CASE WHEN ev.deployment_id IS NULL THEN ev.user_id END, ev.deployment_id, left(p_reason, 200), actor)
        ON CONFLICT DO NOTHING;
    END IF;
    PERFORM admin_log(actor, 'ABUSE_SIGNAL_' || p_action, 'abuse_signal', p_event::text,
        jsonb_build_object('rule', ev.rule_code, 'allowlist', COALESCE(p_allowlist, false)));
    RETURN true;
END $$;

CREATE OR REPLACE FUNCTION admin_abuse_allowlist_list()
RETURNS TABLE (id uuid, rule_code text, user_id uuid, deployment_id uuid, reason text, created_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
    PERFORM abuse_assert_admin();
    RETURN QUERY SELECT a.id, a.rule_code, a.user_id, a.deployment_id, a.reason, a.created_at
    FROM abuse_signal_allowlist a ORDER BY a.created_at DESC LIMIT 500;
END $$;

CREATE OR REPLACE FUNCTION admin_abuse_allowlist_remove(p_id uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE actor uuid := abuse_assert_admin(); n integer;
BEGIN
    DELETE FROM abuse_signal_allowlist WHERE id = p_id;
    GET DIAGNOSTICS n = ROW_COUNT;
    IF n > 0 THEN PERFORM admin_log(actor, 'ABUSE_ALLOWLIST_REMOVE', 'abuse_allowlist', p_id::text, NULL); END IF;
    RETURN n > 0;
END $$;

REVOKE ALL ON FUNCTION abuse_signal_record(text, text, text, integer, text, text, uuid, uuid, jsonb),
    abuse_signal_claim_notice(uuid), abuse_signal_set_notice_result(uuid, text), abuse_signal_allowed_rules(uuid, uuid),
    abuse_free_plan_restricted(uuid), admin_abuse_signal_list(text, integer), admin_abuse_signal_classify(uuid, text),
    admin_abuse_signal_resolve(uuid, text, boolean, text), admin_abuse_allowlist_list(), admin_abuse_allowlist_remove(uuid)
    FROM PUBLIC;
GRANT EXECUTE ON FUNCTION abuse_signal_record(text, text, text, integer, text, text, uuid, uuid, jsonb),
    abuse_signal_claim_notice(uuid), abuse_signal_set_notice_result(uuid, text), abuse_signal_allowed_rules(uuid, uuid),
    abuse_free_plan_restricted(uuid), admin_abuse_signal_list(text, integer), admin_abuse_signal_classify(uuid, text),
    admin_abuse_signal_resolve(uuid, text, boolean, text), admin_abuse_allowlist_list(), admin_abuse_allowlist_remove(uuid)
    TO hosting_app;
