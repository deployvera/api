-- Yalnız test kullanıcılarının bulunduğu geçiş döneminde 061 ile güvenli
-- biçimde kapatılmış aktif GitHub dağıtımlarını yeniden doğrulama kuyruğuna
-- al. Kayıt ancak kullanıcının güncel OAuth erişimi, DB installation bağı ve
-- Coolify source_id aynı installation'ı gösterirse API tarafından açılır.
DROP FUNCTION IF EXISTS legacy_github_authorization_targets();
CREATE FUNCTION legacy_github_authorization_targets()
RETURNS TABLE (
    deployment_id UUID,
    user_id UUID,
    coolify_app_uuid TEXT,
    repo_url TEXT,
    branch TEXT,
    source_installation_id BIGINT
)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT d.id, d.user_id, d.coolify_app_uuid, d.repo_url, d.branch,
           d.source_installation_id
    FROM deployments d
    JOIN services s ON s.id = d.service_id
    WHERE d.source_provider = 'GITHUB'
      AND d.auto_deploy = FALSE
      AND d.coolify_resource_kind = 'APPLICATION'
      AND d.coolify_app_uuid IS NOT NULL
      AND d.repo_url IS NOT NULL
      AND s.status = 'ACTIVE'
    ORDER BY d.created_at ASC
$$;

REVOKE ALL ON FUNCTION legacy_github_authorization_targets() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION legacy_github_authorization_targets() TO hosting_app;
