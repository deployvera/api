-- İmzalı Gitea push'u yalnız allowlist'teki kullanıcının açık, etkin
-- deployment'ına ulaşabilir. Webhook anonim geldiği için RLS'i bu dar
-- SECURITY DEFINER sorgusu dışında aşmaz.
CREATE OR REPLACE FUNCTION gitea_push_deployment_targets(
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
  JOIN users u ON u.id = d.user_id
  JOIN internal_gitea_allowlist a ON lower(a.email) = lower(u.email)
  WHERE d.source_provider = 'PUBLIC'
    AND lower(trim(trailing '/' FROM d.repo_url)) = lower(trim(trailing '/' FROM p_repo_url))
    AND d.branch = p_branch
    AND d.auto_deploy IS TRUE
    AND d.coolify_resource_kind = 'APPLICATION'
    AND d.coolify_app_uuid IS NOT NULL
    AND a.enabled IS TRUE
    AND s.status = 'ACTIVE'
    AND s.resource_pool_state NOT IN ('ATTACHING', 'ERROR')
    AND s.disk_pool_state NOT IN ('ATTACHING', 'ERROR')
$$;

REVOKE ALL ON FUNCTION gitea_push_deployment_targets(TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION gitea_push_deployment_targets(TEXT, TEXT) TO hosting_app;

-- Coolify public depolar için kendi native webhook'unu açabiliyor. Gitea
-- kayıtları ise sadece imzalı API webhook'u ile tetiklenmelidir; bu fonksiyon
-- uygulama açılışında eski kayıtların native anahtarını da kapatır.
CREATE OR REPLACE FUNCTION internal_gitea_native_auto_deploy_targets(
  p_public_origin TEXT
)
RETURNS TABLE (
  deployment_id UUID,
  coolify_app_uuid TEXT
)
LANGUAGE sql
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
  SELECT d.id, d.coolify_app_uuid
  FROM deployments d
  WHERE d.source_provider = 'PUBLIC'
    AND lower(trim(trailing '/' FROM d.repo_url)) LIKE
      lower(trim(trailing '/' FROM p_public_origin)) || '/%'
    AND d.coolify_resource_kind = 'APPLICATION'
    AND d.coolify_app_uuid IS NOT NULL
$$;

REVOKE ALL ON FUNCTION internal_gitea_native_auto_deploy_targets(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION internal_gitea_native_auto_deploy_targets(TEXT) TO hosting_app;
