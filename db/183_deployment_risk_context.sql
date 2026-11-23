-- Build öncesi risk kapısı (repositoryRiskGate) için hesap bağlamı. Tetikleyiciler (webhook,
-- yeniden dağıtım) kullanıcı oturumu olmadan Coolify uygulama kimliğinden çalışır; bu yüzden
-- 141'deki compose_deployment_context gibi dar, yalnız okuyan SECURITY DEFINER işlev.
-- owner_email yalnız geçici e-posta denetimi için döner (liste JS'te, config/disposable-domains.js).
CREATE OR REPLACE FUNCTION deployment_risk_context(p_coolify_app_uuid TEXT)
RETURNS TABLE (
    deployment_id UUID,
    user_id UUID,
    deployment_name TEXT,
    repo_url TEXT,
    owner_email TEXT,
    free_plan BOOLEAN,
    account_age_days INTEGER,
    deployment_age_days INTEGER,
    prior_abuse_events INTEGER
)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT d.id,
           d.user_id,
           d.name,
           d.repo_url,
           u.email,
           COALESCE(s.is_trial, false) OR COALESCE(p.monthly_price, 0) = 0,
           GREATEST(0, EXTRACT(DAY FROM NOW() - u.created_at))::INTEGER,
           GREATEST(0, EXTRACT(DAY FROM NOW() - d.created_at))::INTEGER,
           (
             (SELECT COUNT(*) FROM abuse_signal_events e
               WHERE e.user_id = d.user_id AND e.status = 'OPEN' AND e.level <> 'warn'
                 AND e.created_at > NOW() - INTERVAL '90 days')
             + (SELECT COUNT(*) FROM deployments x
               WHERE x.user_id = d.user_id AND x.id <> d.id AND x.quarantined_at IS NOT NULL)
           )::INTEGER
    FROM deployments d
    JOIN users u ON u.id = d.user_id
    LEFT JOIN services s ON s.id = d.service_id
    LEFT JOIN plans p ON p.id = s.plan_id
    WHERE d.coolify_app_uuid = p_coolify_app_uuid
      AND d.coolify_resource_kind = 'APPLICATION'
    LIMIT 1
$$;

REVOKE ALL ON FUNCTION deployment_risk_context(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION deployment_risk_context(TEXT) TO hosting_app;
