-- Gitea push hook hedefleri artık sağlayıcı ve kaynak depo kimliğini de döndürür: depoya özel
-- sırla imzalanmış bir istek, yalnız imzalanan repository.id ile eşleşen dağıtımları tetikleyebilir
-- (full_name saldırgan denetiminde). Eski işlev geriye uyumluluk için korunur.
-- Gitea push hooks follow the same access rule as the connector: Internal-mode
-- deployments allow their signed-in users; otherwise the account must be in
-- the explicit Gitea allowlist.
CREATE OR REPLACE FUNCTION gitea_push_deployment_targets_v2(
  p_repo_url TEXT,
  p_branch TEXT,
  p_internal_mode BOOLEAN
)
RETURNS TABLE (
  deployment_id UUID,
  user_id UUID,
  coolify_app_uuid TEXT,
  source_provider TEXT,
  source_project_id BIGINT
)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
  SELECT d.id, d.user_id, d.coolify_app_uuid, d.source_provider::text, d.source_project_id::bigint
  FROM deployments d
  JOIN services s ON s.id = d.service_id
  WHERE d.branch = p_branch
    AND d.auto_deploy IS TRUE
    AND d.coolify_resource_kind = 'APPLICATION'
    AND d.coolify_app_uuid IS NOT NULL
    AND s.status = 'ACTIVE'
    AND s.resource_pool_state NOT IN ('ATTACHING', 'ERROR')
    AND s.disk_pool_state NOT IN ('ATTACHING', 'ERROR')
    AND (
      (
        d.source_provider = 'GITEA'
        AND d.source_webhook_id IS NOT NULL
        AND lower(trim(trailing '/' FROM d.repo_url)) = lower(trim(trailing '/' FROM p_repo_url))
        AND EXISTS (SELECT 1 FROM gitea_connections c WHERE c.user_id = d.user_id)
        AND (p_internal_mode IS TRUE OR internal_gitea_user_allowed(d.user_id))
      )
      OR
      (
        d.source_provider = 'PUBLIC'
        AND lower(trim(trailing '/' FROM d.repo_url)) = lower(trim(trailing '/' FROM p_repo_url))
        AND EXISTS (
          SELECT 1 FROM internal_gitea_allowlist a
          JOIN users u ON lower(u.email) = lower(a.email)
          WHERE u.id = d.user_id AND a.enabled IS TRUE
        )
      )
    )
$$;

REVOKE ALL ON FUNCTION gitea_push_deployment_targets_v2(TEXT, TEXT, BOOLEAN) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gitea_push_deployment_targets_v2(TEXT, TEXT, BOOLEAN) TO hosting_app;
