-- GitHub App'in tek merkezi webhook'u, push yapılan repo+dal için etkin olan
-- bütün deployment'ları bulur. Kullanıcı bağlamı olmayan webhook isteğinin
-- RLS'i genel tablo okuma yetkisiyle aşmasına izin verilmez; yalnız gereken
-- üç kimlik bu dar SECURITY DEFINER yüzeyinden döner.
CREATE OR REPLACE FUNCTION github_push_deployment_targets(
    p_repo_url TEXT,
    p_branch TEXT
)
RETURNS TABLE (
    deployment_id UUID,
    user_id UUID,
    coolify_app_uuid TEXT
)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT d.id, d.user_id, d.coolify_app_uuid
    FROM deployments d
    JOIN services s ON s.id = d.service_id
    WHERE lower(trim(trailing '/' FROM d.repo_url)) IN (
              lower(p_repo_url),
              lower(p_repo_url || '.git')
          )
      AND d.branch = p_branch
      AND d.auto_deploy = true
      AND d.coolify_resource_kind = 'APPLICATION'
      AND d.coolify_app_uuid IS NOT NULL
      AND s.status = 'ACTIVE'
$$;

REVOKE ALL ON FUNCTION github_push_deployment_targets(TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION github_push_deployment_targets(TEXT, TEXT) TO hosting_app;

CREATE INDEX IF NOT EXISTS deployments_github_push_target_idx
    ON deployments (lower(trim(trailing '/' FROM repo_url)), branch)
    WHERE auto_deploy = true AND coolify_app_uuid IS NOT NULL;
