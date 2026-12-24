-- Ücretli müşteride güvenlik kuralı eşleşmesi: hesap/hizmet askıya alınmaz, yeni derleme engellenir ve sahibe
-- "24 saat içinde düzeltilmezse dağıtım durdurulur" uyarısı gider. Süre dolunca depo yeniden taranır; eşleşme
-- sürüyorsa YALNIZ o dağıtım durdurulup karantinaya alınır, düzelmişse uyarı kapanır.
-- Ücretsiz/deneme hesapları mevcut akışta kalır (hesap + hizmet askıya alınır).
-- Uygulama tablosu doğrudan okuyamaz; yalnız sunucu bağlamındaki SECURITY DEFINER işlevler (src/lib/paid-risk-grace.js).
CREATE TABLE IF NOT EXISTS deployment_risk_warnings (
    deployment_id uuid PRIMARY KEY REFERENCES deployments(id) ON DELETE CASCADE,
    user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    rule_code text NOT NULL CHECK (rule_code ~ '^[A-Z0-9_]{1,80}$'),
    first_seen_at timestamptz NOT NULL DEFAULT now(),
    deadline_at timestamptz NOT NULL,
    notified_at timestamptz,
    enforced_at timestamptz,
    resolved_at timestamptz,
    resolution text CHECK (resolution IS NULL OR resolution IN ('FIXED', 'ENFORCED', 'DISMISSED'))
);
CREATE INDEX IF NOT EXISTS deployment_risk_warnings_due_idx
    ON deployment_risk_warnings (deadline_at) WHERE resolved_at IS NULL;
ALTER TABLE deployment_risk_warnings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON deployment_risk_warnings FROM PUBLIC, hosting_app;

-- Dağıtımın hizmeti ücretli mi: fiyatı > 0 plan, deneme değil, ACTIVE. Yönetici hesabı ücretli sayılmaz (ayrı korunur).
CREATE OR REPLACE FUNCTION deployment_owner_is_paying(p_deployment_id uuid)
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM deployments d
        JOIN services s ON s.id = d.service_id
        JOIN plans p ON p.id = s.plan_id
        WHERE d.id = p_deployment_id
          AND s.status = 'ACTIVE'
          AND NOT COALESCE(s.is_trial, false)
          AND COALESCE(p.monthly_price, 0) > 0
    )
$$;

-- Uyarıyı aç (yoksa) ya da mevcut açık uyarıyı döndür. Bildirim yalnız ilk açılışta gönderilir (needs_notice).
CREATE OR REPLACE FUNCTION risk_warning_open(p_deployment_id uuid, p_rule text, p_hours integer DEFAULT 24)
RETURNS TABLE (
    deadline_at timestamptz,
    needs_notice boolean,
    overdue boolean,
    owner_email text,
    owner_name text,
    owner_language text,
    project_name text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    w deployment_risk_warnings%ROWTYPE;
    owner uuid;
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'RISK_GRACE_SERVER_ONLY'; END IF;
    IF p_rule !~ '^[A-Z0-9_]{1,80}$' THEN RAISE EXCEPTION 'RISK_GRACE_RULE_INVALID'; END IF;
    SELECT d.user_id INTO owner FROM deployments d WHERE d.id = p_deployment_id;
    IF owner IS NULL THEN RETURN; END IF;

    INSERT INTO deployment_risk_warnings AS r (deployment_id, user_id, rule_code, deadline_at)
    VALUES (p_deployment_id, owner, p_rule, now() + make_interval(hours => GREATEST(1, LEAST(p_hours, 168))))
    ON CONFLICT (deployment_id) DO UPDATE
       -- Kapanmış (düzeltilmiş) uyarı yeniden eşleşirse yeni süre başlar; açık uyarının süresi uzatılmaz.
       SET rule_code = EXCLUDED.rule_code,
           first_seen_at = CASE WHEN r.resolved_at IS NOT NULL THEN now() ELSE r.first_seen_at END,
           deadline_at = CASE WHEN r.resolved_at IS NOT NULL THEN EXCLUDED.deadline_at ELSE r.deadline_at END,
           notified_at = CASE WHEN r.resolved_at IS NOT NULL THEN NULL ELSE r.notified_at END,
           enforced_at = CASE WHEN r.resolved_at IS NOT NULL THEN NULL ELSE r.enforced_at END,
           resolution = CASE WHEN r.resolved_at IS NOT NULL THEN NULL ELSE r.resolution END,
           resolved_at = NULL
    RETURNING * INTO w;

    UPDATE deployment_risk_warnings SET notified_at = now()
    WHERE deployment_id = p_deployment_id AND notified_at IS NULL;

    RETURN QUERY
    SELECT w.deadline_at,
           w.notified_at IS NULL,
           w.deadline_at <= now(),
           u.email::text,
           u.name::text,
           COALESCE(NULLIF(lower(trim(u.preferred_language)), ''), 'en')::text,
           (SELECT d.name::text FROM deployments d WHERE d.id = p_deployment_id)
    FROM users u WHERE u.id = w.user_id;
END;
$$;

-- Süresi dolmuş, uygulanmamış uyarılar (yeniden tarama için kaynak bilgisiyle).
CREATE OR REPLACE FUNCTION risk_warnings_due()
RETURNS TABLE (
    deployment_id uuid,
    user_id uuid,
    rule_code text,
    deployment_name text,
    repo_url text,
    branch text,
    source_provider text,
    coolify_app_uuid text,
    coolify_resource_kind text
)
LANGUAGE plpgsql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'RISK_GRACE_SERVER_ONLY'; END IF;
    RETURN QUERY
    SELECT w.deployment_id, w.user_id, w.rule_code, d.name::text, d.repo_url::text, d.branch::text,
           COALESCE(d.source_provider, 'PUBLIC')::text, d.coolify_app_uuid::text,
           COALESCE(d.coolify_resource_kind, 'APPLICATION')::text
    FROM deployment_risk_warnings w
    JOIN deployments d ON d.id = w.deployment_id
    WHERE w.resolved_at IS NULL AND w.enforced_at IS NULL AND w.deadline_at <= now();
END;
$$;

CREATE OR REPLACE FUNCTION risk_warning_close(p_deployment_id uuid, p_resolution text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF app_current_user_id() IS NOT NULL THEN RAISE EXCEPTION 'RISK_GRACE_SERVER_ONLY'; END IF;
    IF p_resolution NOT IN ('FIXED', 'ENFORCED', 'DISMISSED') THEN RAISE EXCEPTION 'RISK_GRACE_RESOLUTION_INVALID'; END IF;
    UPDATE deployment_risk_warnings
       SET resolved_at = now(), resolution = p_resolution,
           enforced_at = CASE WHEN p_resolution = 'ENFORCED' THEN now() ELSE enforced_at END
     WHERE deployment_id = p_deployment_id AND resolved_at IS NULL;
END;
$$;

REVOKE ALL ON FUNCTION deployment_owner_is_paying(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION risk_warning_open(uuid, text, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION risk_warnings_due() FROM PUBLIC;
REVOKE ALL ON FUNCTION risk_warning_close(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION deployment_owner_is_paying(uuid) TO hosting_app;
GRANT EXECUTE ON FUNCTION risk_warning_open(uuid, text, integer) TO hosting_app;
GRANT EXECUTE ON FUNCTION risk_warnings_due() TO hosting_app;
GRANT EXECUTE ON FUNCTION risk_warning_close(uuid, text) TO hosting_app;
