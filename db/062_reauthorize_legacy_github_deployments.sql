-- 061 güvenlik migration'ı installation bağı bilinmeyen eski GitHub
-- deployment'larının auto-deploy'unu fail-closed kapattı. API açılışta bu
-- dar listeyi kullanarak her kaydı ilgili kullanıcının güncel GitHub OAuth
-- yetkisiyle doğrular; yalnız doğrulanan kayıtlar yeniden etkinleştirilir.
CREATE OR REPLACE FUNCTION legacy_github_authorization_targets()
RETURNS TABLE (
    deployment_id UUID,
    user_id UUID,
    coolify_app_uuid TEXT,
    repo_url TEXT,
    branch TEXT
)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT d.id, d.user_id, d.coolify_app_uuid, d.repo_url, d.branch
    FROM deployments d
    JOIN services s ON s.id = d.service_id
    WHERE d.source_provider = 'GITHUB'
      AND d.source_installation_id IS NULL
      AND d.auto_deploy = FALSE
      AND d.coolify_resource_kind = 'APPLICATION'
      AND d.coolify_app_uuid IS NOT NULL
      AND d.repo_url IS NOT NULL
      AND s.status = 'ACTIVE'
    ORDER BY d.created_at ASC
$$;

REVOKE ALL ON FUNCTION legacy_github_authorization_targets() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION legacy_github_authorization_targets() TO hosting_app;
