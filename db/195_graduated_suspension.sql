-- 195 — Kademeli askı: güvenilir hesapta orta seviye kural eşleşmesi yalnız projeyi durdurur.
--   - account_trust_facts(user): güven kararının SQL girdileri (e-posta doğrulaması, /24 ve toplu alan adı bayrakları,
--     ücretli hizmet, 7 günden eski yayına girmiş dağıtım, hesap yaşı). Tek-kullanımlık alan adı listesi JS'te (config/disposable-domains.js).
--   - soft_containment_events + soft_containment_prior_count / soft_containment_record: 30 gün içinde ikinci bulguda tam askı.
--   - deployment_security_notices.rule_code / notice_kind: sahibe görünen "politika nedeniyle durduruldu" bildirimi (/api/security-notices).
-- Üç fonksiyon da yalnız sunucu içindir (app_current_user_id() boşken çalışır). Geri almak:
--   DROP FUNCTION account_trust_facts(uuid); DROP FUNCTION soft_containment_prior_count(uuid, integer);
--   DROP FUNCTION soft_containment_record(uuid, uuid, text); DROP TABLE soft_containment_events;
--   ALTER TABLE deployment_security_notices DROP COLUMN rule_code, DROP COLUMN notice_kind;

ALTER TABLE deployment_security_notices
    ADD COLUMN IF NOT EXISTS rule_code text CHECK (rule_code IS NULL OR rule_code ~ '^[A-Z0-9_]{1,80}$'),
    ADD COLUMN IF NOT EXISTS notice_kind text CHECK (notice_kind IS NULL OR notice_kind IN ('POLICY_STOP'));

CREATE TABLE IF NOT EXISTS soft_containment_events (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    deployment_id uuid REFERENCES deployments(id) ON DELETE SET NULL,
    rule_code text NOT NULL CHECK (rule_code ~ '^[A-Z0-9_]{1,80}$'),
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS soft_containment_events_user_idx ON soft_containment_events (user_id, created_at DESC);
ALTER TABLE soft_containment_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON soft_containment_events FROM PUBLIC, hosting_app;

CREATE OR REPLACE FUNCTION account_trust_facts(p_user_id uuid)
RETURNS TABLE (
    email_verified boolean,
    email_domain text,
    same_subnet_accounts integer,
    same_domain_accounts integer,
    has_paid_service boolean,
    has_seasoned_live_deployment boolean,
    account_age_days integer
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    u users%ROWTYPE;
    subnet text;
    dom text;
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'TRUST_SERVER_ONLY'; END IF;
    SELECT * INTO u FROM users WHERE id = p_user_id;
    IF NOT FOUND THEN RETURN; END IF;
    dom := lower(NULLIF(split_part(u.email, '@', 2), ''));
    subnet := CASE WHEN COALESCE(u.signup_ip, '') = '' THEN NULL
                   WHEN u.signup_ip LIKE '%:%' THEN split_part(u.signup_ip, ':', 1) || ':' || split_part(u.signup_ip, ':', 2) || ':' || split_part(u.signup_ip, ':', 3)
                   ELSE split_part(u.signup_ip, '.', 1) || '.' || split_part(u.signup_ip, '.', 2) || '.' || split_part(u.signup_ip, '.', 3) END;
    RETURN QUERY SELECT
        COALESCE(u.email_verified, false),
        dom,
        CASE WHEN subnet IS NULL THEN 0 ELSE (
            SELECT count(*)::int FROM users o
            WHERE o.role = 'user' AND o.status <> 'DELETED' AND COALESCE(o.signup_ip, '') <> ''
              AND CASE WHEN o.signup_ip LIKE '%:%' THEN split_part(o.signup_ip, ':', 1) || ':' || split_part(o.signup_ip, ':', 2) || ':' || split_part(o.signup_ip, ':', 3)
                       ELSE split_part(o.signup_ip, '.', 1) || '.' || split_part(o.signup_ip, '.', 2) || '.' || split_part(o.signup_ip, '.', 3) END = subnet
        ) END,
        -- Toplu alan adı: aynı alan adından ±24 saatte açılan hesaplar (kamu posta sağlayıcıları sayılmaz; analytics ile aynı liste).
        CASE WHEN dom IS NULL OR dom IN ('gmail.com','googlemail.com','outlook.com','hotmail.com','live.com','yahoo.com','icloud.com','me.com','yandex.com','yandex.ru','proton.me','protonmail.com','gmx.com','gmx.de','web.de','mail.ru','qq.com','163.com','126.com')
             THEN 0 ELSE (
            SELECT count(*)::int FROM users o
            WHERE o.role = 'user' AND o.status <> 'DELETED' AND lower(split_part(o.email, '@', 2)) = dom
              AND abs(extract(epoch FROM (o.created_at - u.created_at))) <= 86400
        ) END,
        EXISTS (
            SELECT 1 FROM services s JOIN plans p ON p.id = s.plan_id
            WHERE s.user_id = p_user_id AND s.status = 'ACTIVE' AND NOT COALESCE(s.is_trial, false) AND COALESCE(p.monthly_price, 0) > 0
        ),
        EXISTS (
            SELECT 1 FROM deployments d
            WHERE d.user_id = p_user_id AND d.created_at <= now() - interval '7 days'
              AND (d.status = 'LIVE' OR d.last_deployed_at IS NOT NULL)
        ),
        GREATEST(0, floor(extract(epoch FROM (now() - u.created_at)) / 86400))::int;
END;
$$;

-- Son N günde bu kullanıcıya uygulanmış hafif (yalnız proje) müdahale sayısı.
CREATE OR REPLACE FUNCTION soft_containment_prior_count(p_user_id uuid, p_days integer DEFAULT 30)
RETURNS integer
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'TRUST_SERVER_ONLY'; END IF;
    RETURN (SELECT count(*)::int FROM soft_containment_events
            WHERE user_id = p_user_id AND created_at > now() - make_interval(days => GREATEST(1, LEAST(p_days, 365))));
END;
$$;

-- Hafif müdahaleyi kaydeder ve sahibe görünen bildirimi açar (deployment_security_notices, state CONTAINED).
CREATE OR REPLACE FUNCTION soft_containment_record(p_user_id uuid, p_deployment_id uuid, p_rule text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'TRUST_SERVER_ONLY'; END IF;
    IF p_rule !~ '^[A-Z0-9_]{1,80}$' THEN RAISE EXCEPTION 'SOFT_CONTAINMENT_RULE_INVALID'; END IF;
    INSERT INTO soft_containment_events (user_id, deployment_id, rule_code) VALUES (p_user_id, p_deployment_id, p_rule);
    IF p_deployment_id IS NOT NULL AND EXISTS (SELECT 1 FROM deployments d WHERE d.id = p_deployment_id AND d.user_id = p_user_id) THEN
        INSERT INTO deployment_security_notices AS n (deployment_id, owner_id, state, rule_code, notice_kind)
        VALUES (p_deployment_id, p_user_id, 'CONTAINED', p_rule, 'POLICY_STOP')
        ON CONFLICT (deployment_id) DO UPDATE
        SET state = 'CONTAINED', owner_id = EXCLUDED.owner_id, rule_code = EXCLUDED.rule_code, notice_kind = 'POLICY_STOP',
            detected_at = now(), updated_at = now();
    END IF;
END;
$$;

REVOKE ALL ON FUNCTION account_trust_facts(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION soft_containment_prior_count(uuid, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION soft_containment_record(uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION account_trust_facts(uuid) TO hosting_app;
GRANT EXECUTE ON FUNCTION soft_containment_prior_count(uuid, integer) TO hosting_app;
GRANT EXECUTE ON FUNCTION soft_containment_record(uuid, uuid, text) TO hosting_app;
