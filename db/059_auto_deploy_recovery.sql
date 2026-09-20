-- Webhook teslimatı hiç gelmezse arka plan uzlaştırıcısının yalnız otomatik
-- deploy hedeflerini görebileceği dar SECURITY DEFINER yüzeyi.
CREATE OR REPLACE FUNCTION github_auto_deploy_recovery_targets(p_limit INTEGER DEFAULT 100)
RETURNS TABLE (
    deployment_id UUID,
    user_id UUID,
    coolify_app_uuid TEXT,
    repo_url TEXT,
    branch TEXT,
    status TEXT
)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT d.id, d.user_id, d.coolify_app_uuid, d.repo_url, d.branch, d.status
    FROM deployments d
    JOIN services s ON s.id = d.service_id
    WHERE d.auto_deploy = true
      AND d.source_provider = 'GITHUB'
      AND d.coolify_resource_kind = 'APPLICATION'
      AND d.coolify_app_uuid IS NOT NULL
      AND d.repo_url IS NOT NULL
      AND s.status = 'ACTIVE'
    ORDER BY d.updated_at ASC
    LIMIT LEAST(GREATEST(COALESCE(p_limit, 100), 1), 100)
$$;

REVOKE ALL ON FUNCTION github_auto_deploy_recovery_targets(INTEGER) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION github_auto_deploy_recovery_targets(INTEGER) TO hosting_app;
